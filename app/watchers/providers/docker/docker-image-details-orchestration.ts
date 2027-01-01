import { getDefaultDigestWatch } from '../../../configuration/index.js';
import {
  BUILT_IMAGE_REFERENCE_LABEL,
  readBuiltImageTag,
} from '../../../image-builds/recreate-reference.js';
import {
  type Container,
  getCanonicalContainerName,
  normalizeContainerHealth,
  normalizeHealthFailingStreak,
} from '../../../model/container.js';
import { pickLabelOwnedFlat, toDeclaredProjection } from '../../../model/label-owned.js';
import * as registry from '../../../registry/index.js';
import { detectSourceRepoFromImageMetadata } from '../../../release-notes/index.js';
import * as storeContainer from '../../../store/container.js';
import { parse as parseSemver, transform as transformTag } from '../../../tag/index.js';
import {
  classifyTagPrecision,
  getNumericTagShape,
  type TagPrecision,
} from '../../../tag/precision.js';
import { getErrorMessage } from '../../../util/error.js';
import parseImageName from '../../../util/parse-image-name.js';
import { omitImageInheritedComposeLabels } from './compose-label-provenance.js';
import {
  getDockerWatcherRegistryId,
  getDockerWatcherSourceKey,
  isDockerWatcher,
  mergeConfigWithImgset,
  resolveContainerDependsOn,
  resolveLabelsFromContainer,
  warnTriggerCategoryScopeChangeIfNeeded,
} from './container-init.js';
import {
  canonicalizeContainerName,
  getContainerDisplayName,
  getContainerName,
  getImageReferenceCandidates,
  getImageReferenceCandidatesFromParsedImage,
  getInspectValueByPath,
  getOrderedRepoDigests,
  getRecreateOptions,
  getSemverTagFromInspectPath,
  isDigestToWatch,
  type ResolvedImgset,
  shouldUpdateDisplayNameFromContainerName,
} from './docker-helpers.js';
import { isLocallyBuiltImage } from './docker-image-origin.js';
import { normalizeContainer } from './image-comparison.js';
import { getInspectableImageRef, OPERATOR_ONLY_LABELS } from './image-label-provenance.js';
import { ddActionAuto, ddRuntimeRollbackImage } from './label.js';
import {
  areRuntimeDetailsEqual,
  getRuntimeDetailsFromContainerSummary,
  getRuntimeDetailsFromInspect,
  mergeRuntimeDetails,
  normalizeRuntimeDetails,
} from './runtime-details.js';
import { resolveTriggerLabelValuesPure } from './trigger-label-resolution.js';
import { applyDockerDeclarativeUpdatePolicy } from './update-policy.js';

export interface ContainerLabelOverrides {
  includeTags?: string;
  excludeTags?: string;
  transformTags?: string;
  tagFamily?: string;
  tagPinInfo?: string;
  tagCeiling?: string;
  tagStops?: string;
  linkTemplate?: string;
  portLabel?: string;
  displayName?: string;
  displayIcon?: string;
  actionTriggerInclude?: string;
  actionTriggerExclude?: string;
  notificationTriggerInclude?: string;
  notificationTriggerExclude?: string;
  /** Action category only — no notification counterpart, no deprecated mirror. */
  actionTriggerAuto?: string;
  /** @deprecated compat mirror — see Container.triggerInclude/triggerExclude. */
  triggerInclude?: string;
  /** @deprecated compat mirror. */
  triggerExclude?: string;
  registryLookupImage?: string;
  registryLookupUrl?: string;
}

export type DockerContainerSummary = {
  Id: string;
  Image: string;
  /** Image ID the container was created from; unlike `Image`, it never drifts to a re-pulled tag. */
  ImageID?: string;
  Labels?: Record<string, string>;
  State?: string;
  Names?: string[];
  Ports?: unknown;
  Mounts?: unknown;
};

export interface DockerContainerInspectPayload {
  Config?: {
    Image?: string;
    [key: string]: unknown;
  };
  State?: {
    Health?: {
      Status?: string;
      FailingStreak?: number;
    };
    [key: string]: unknown;
  };
  // Structurally satisfies `DockerApiBindMountInspector` (see
  // `ComposePathBindMounts.ts`) so `watcher.dockerApi` can be forwarded
  // straight into compose-based dependency detection for self-container
  // bind-mount path translation.
  HostConfig?: {
    Binds?: string[];
  };
  [key: string]: unknown;
}

interface DockerImageInspectPayload {
  Id: string;
  RepoTags?: string[];
  RepoDigests?: string[];
  Architecture?: string;
  Os?: string;
  Variant?: string;
  Created?: string;
  Config?: {
    Labels?: Record<string, string>;
  };
  [key: string]: unknown;
}

interface ParsedDockerImageReference {
  path: string;
  domain?: string;
  tag?: string;
  [key: string]: unknown;
}

interface ResolvedContainerLabelOverrides {
  includeTags?: string;
  excludeTags?: string;
  transformTags?: string;
  tagFamily?: string;
  tagPinInfo?: string;
  tagCeiling?: string;
  tagStops?: string;
  linkTemplate?: string;
  linkDocTemplate?: string;
  linkChangelogTemplate?: string;
  linkUpstreamTemplate?: string;
  portLabel?: string;
  displayName?: string;
  displayIcon?: string;
  actionTriggerInclude?: string;
  actionTriggerExclude?: string;
  notificationTriggerInclude?: string;
  notificationTriggerExclude?: string;
  actionTriggerAuto?: string;
  triggerInclude?: string;
  triggerExclude?: string;
  lookupImage?: string;
  inspectTagPath?: string;
  inspectTagVersionOnly?: string;
}

interface ResolvedContainerConfig {
  includeTags?: string;
  excludeTags?: string;
  transformTags?: string;
  tagFamily?: string;
  tagPinInfo?: boolean;
  tagCeiling?: string;
  tagStops?: string;
  linkTemplate?: string;
  linkDocTemplate?: string;
  linkChangelogTemplate?: string;
  linkUpstreamTemplate?: string;
  portLabel?: string;
  displayName?: string;
  displayIcon?: string;
  actionTriggerInclude?: string;
  actionTriggerExclude?: string;
  notificationTriggerInclude?: string;
  notificationTriggerExclude?: string;
  actionTriggerAuto?: string;
  triggerInclude?: string;
  triggerExclude?: string;
  lookupImage?: string;
  inspectTagPath?: string;
  inspectTagVersionOnly?: string;
  watchDigest?: string;
}

interface ResolvedContainerImageState {
  parsedImage: ParsedDockerImageReference;
  resolvedConfig: ResolvedContainerConfig;
  tagName: string;
  isSemver: boolean;
  tagPrecision: TagPrecision;
  watchDigest: boolean;
  repoDigest: string | undefined;
  repoDigests: string[] | undefined;
}

interface DockerImageDetailsWatcher {
  name: string;
  agent?: string;
  configuration: {
    watchevents: boolean;
    composedependencies?: boolean;
    host?: string;
    socket?: string;
    protocol?: string;
    port?: number;
    maturitymode?: 'all' | 'mature';
    maturityminagedays?: number;
    tag?: {
      family?: string;
      pin?: {
        info?: boolean;
      };
    };
  };
  dockerApi: {
    getContainer: (id: string) => { inspect: () => Promise<DockerContainerInspectPayload> };
    getImage: (imageId: string) => { inspect: () => Promise<DockerImageInspectPayload> };
    version?: () => Promise<unknown>;
    modem?: { version?: string };
  };
  log: {
    warn: (message: string) => void;
    debug: (message: string) => void;
  };
  ensureLogger: () => void;
  ensureRemoteAuthHeaders: () => Promise<void>;
}

interface DockerImageDetailsHelpers {
  resolveLabelsFromContainer: (
    containerLabels: Record<string, string>,
    overrides?: ContainerLabelOverrides,
  ) => ResolvedContainerLabelOverrides;
  mergeConfigWithImgset: (
    labelOverrides: ResolvedContainerLabelOverrides,
    matchingImgset: ResolvedImgset | undefined,
    containerLabels: Record<string, string>,
    watcherTagDefaults?: {
      family?: string;
      pin?: { info?: boolean };
    },
  ) => ResolvedContainerConfig;
  normalizeContainer: (container: Container) => Container;
  resolveImageName: (
    imageName: string,
    image: DockerImageInspectPayload,
    containerName?: string,
  ) => ParsedDockerImageReference | undefined;
  resolveTagName: (
    parsedImage: ParsedDockerImageReference,
    image: DockerImageInspectPayload,
    inspectTagPath: string | undefined,
    transformTagsFromLabel: string | undefined,
    containerId: string,
    inspectTagVersionOnly?: boolean,
  ) => string;
  getMatchingImgsetConfiguration: (
    parsedImage: ParsedDockerImageReference,
  ) => ResolvedImgset | undefined;
}

export function createDockerImageDetailsHelpers(
  watcher: Pick<
    DockerImageDetailsHelpers,
    'resolveImageName' | 'resolveTagName' | 'getMatchingImgsetConfiguration'
  >,
): DockerImageDetailsHelpers {
  return {
    resolveLabelsFromContainer,
    mergeConfigWithImgset,
    normalizeContainer,
    resolveImageName: (...args) => watcher.resolveImageName(...args),
    resolveTagName: (...args) => watcher.resolveTagName(...args),
    getMatchingImgsetConfiguration: (...args) => watcher.getMatchingImgsetConfiguration(...args),
  };
}

type RuntimeDetails = ReturnType<typeof getRuntimeDetailsFromContainerSummary>;

interface ResolveContainerImageStateContext {
  watcher: DockerImageDetailsWatcher;
  container: DockerContainerSummary;
  dockerContainerName: string;
  labelOverrides: ContainerLabelOverrides;
  image: DockerImageInspectPayload;
  containerInspect: DockerContainerInspectPayload | undefined;
  helpers: DockerImageDetailsHelpers;
}

interface RefreshStoredContainerImageFieldsContext {
  requireImageDetails?: boolean;
  watcher: DockerImageDetailsWatcher;
  container: DockerContainerSummary;
  dockerContainerName: string;
  labelOverrides: ContainerLabelOverrides;
  helpers: DockerImageDetailsHelpers;
  containerInStore: Container;
  containerInspect: DockerContainerInspectPayload | undefined;
}

interface RefreshContainerAlreadyInStoreContext
  extends Omit<RefreshStoredContainerImageFieldsContext, 'containerInspect'> {
  runtimeDetailsFromSummary: RuntimeDetails;
}

function refreshContainerIdentityFromSummary(
  containerInStore: Container,
  dockerContainerName: string,
) {
  const existingName = containerInStore.name || '';
  if (dockerContainerName === '' || existingName === dockerContainerName) {
    return;
  }
  // The update executor renames the outgoing container to
  // `${name}-old-${Date.now()}` before creating its replacement, and a full scan
  // can list it under that name before the cleanup removes it. Persisting the
  // transient name poisons the record the same way the rename event did (#535,
  // guarded in updateContainerFromInspect): the replacement no longer matches it
  // by name, and the update-policy stash skips rollback-named records, so the
  // replacement loses its update policy (#1280). The rename is provably ours only
  // when stripping the rollback suffix reconstructs the stored name.
  if (getCanonicalContainerName(dockerContainerName) === existingName) {
    return;
  }

  const shouldUpdateDisplayName = shouldUpdateDisplayNameFromContainerName(
    dockerContainerName,
    existingName,
    containerInStore.displayName,
  );

  containerInStore.name = dockerContainerName;
  if (shouldUpdateDisplayName) {
    containerInStore.displayName = getContainerDisplayName(
      dockerContainerName,
      containerInStore.image?.name || '',
    );
  }
}

async function resolveRuntimeDetailsForStoredContainer(
  runtimeDetailsFromSummary: RuntimeDetails,
  currentRuntimeDetails: unknown,
  containerInspect: DockerContainerInspectPayload | undefined,
) {
  const cachedRuntimeDetails = normalizeRuntimeDetails(currentRuntimeDetails);
  const runtimeDetailsToApply = mergeRuntimeDetails(
    runtimeDetailsFromSummary,
    cachedRuntimeDetails,
  );

  if (!containerInspect) {
    return runtimeDetailsToApply;
  }

  return mergeRuntimeDetails(getRuntimeDetailsFromInspect(containerInspect), runtimeDetailsToApply);
}

function reconcileStoredContainerStatus(
  containerInStore: Container,
  summaryStatus: string | undefined,
) {
  if (
    typeof summaryStatus === 'string' &&
    summaryStatus !== '' &&
    containerInStore.status !== summaryStatus
  ) {
    containerInStore.status = summaryStatus;
  }
}

function backfillStoredTagPrecision(containerInStore: Container) {
  if (containerInStore.image?.tag && containerInStore.image.tag.tagPrecision === undefined) {
    containerInStore.image.tag.tagPrecision = classifyTagPrecision(
      containerInStore.image.tag.value,
      containerInStore.transformTags,
    );
  }
}

async function refreshStoredContainerImageFields(
  context: RefreshStoredContainerImageFieldsContext,
) {
  const {
    watcher,
    container,
    dockerContainerName,
    labelOverrides,
    helpers,
    containerInStore,
    containerInspect,
  } = context;
  backfillStoredTagPrecision(containerInStore);

  try {
    const currentImage = await watcher.dockerApi
      .getImage(getInspectableImageRef(container))
      .inspect();
    const referenceCandidates = getImageReferenceCandidates(
      containerInStore.image?.name,
      extractRegistryDomainForMatching(containerInStore.image?.registry?.url),
    );
    const freshOrderedRepoDigests = getOrderedRepoDigests(currentImage, referenceCandidates);
    const freshDigestRepo = freshOrderedRepoDigests?.[0];
    const freshImageId = currentImage.Id;
    // Keep isLocalImage in sync with the live Docker image inspect every
    // cycle — independent of shouldRepairStoredImageReference below, and
    // spread forward by the repair branch's `...containerInStore.image`.
    // A row written before Compose labels were attributed to their source can
    // still hold ones its image baked in; re-derive them every cycle so the
    // workload identity heals without the container being recreated.
    if (containerInStore.labels) {
      containerInStore.labels = omitImageInheritedComposeLabels(
        containerInStore.labels,
        currentImage.Config?.Labels,
      );
    }
    containerInStore.image.isLocalImage = await isLocallyBuiltImage(
      watcher.dockerApi,
      currentImage,
      freshDigestRepo !== undefined,
    );
    // Re-derive the full ordered candidate list every cycle (not just when
    // digest.repo/image id changed) so a store poisoned with a stale/wrong
    // digest.repo self-heals: handleDigestWatch (image-comparison.ts) anchors
    // on repoDigests when present, so a fresh list here lets it re-anchor even
    // when the old digest.repo isn't among the freshly derived entries (#669).
    containerInStore.image.digest.repoDigests = freshOrderedRepoDigests;

    // Re-resolved every cycle (not just inside the repair branch below) so
    // digest.watch can be re-derived unconditionally — see the re-derivation
    // block after the repair branch for why (#1070).
    const resolvedImageState = resolveContainerImageState({
      watcher,
      container,
      dockerContainerName,
      labelOverrides,
      image: currentImage,
      containerInspect,
      helpers,
    });

    // A first discovery whose inspect failed cached the summary's alias, which looks
    // resolved, so a verified built reference is compared with it as well.
    const needsRepair = shouldRepairStoredImageReference(containerInStore);
    const isBuilt =
      readVerifiedBuiltReference(container.Labels || {}, containerInspect, currentImage) !==
      undefined;
    if (needsRepair || isBuilt) {
      if (resolvedImageState) {
        const refreshedContainer = helpers.normalizeContainer({
          ...containerInStore,
          image: {
            ...containerInStore.image,
            id: freshImageId,
            registry: {
              ...(containerInStore.image.registry || { name: 'unknown', url: '' }),
              url:
                resolvedImageState.parsedImage.domain ??
                // A built tag without a domain means Docker Hub, whatever is stored.
                (isBuilt ? undefined : containerInStore.image.registry?.url) ??
                'docker.io',
              lookupImage: resolvedImageState.resolvedConfig.lookupImage,
            },
            name: resolvedImageState.parsedImage.path,
            tag: {
              value: resolvedImageState.tagName,
              semver: resolvedImageState.isSemver,
              tagPrecision: resolvedImageState.tagPrecision,
            },
            digest: {
              ...containerInStore.image.digest,
              watch: resolvedImageState.watchDigest,
              repo: resolvedImageState.repoDigest,
              repoDigests: resolvedImageState.repoDigests,
              value:
                resolvedImageState.repoDigest !== undefined &&
                resolvedImageState.repoDigest !== containerInStore.image.digest.repo
                  ? resolvedImageState.repoDigest
                  : (containerInStore.image.digest.value ?? resolvedImageState.repoDigest),
            },
            architecture: currentImage.Architecture ?? containerInStore.image.architecture,
            os: currentImage.Os ?? containerInStore.image.os,
            variant: currentImage.Variant ?? containerInStore.image.variant,
            created: currentImage.Created ?? containerInStore.image.created,
          },
          sourceRepo: detectSourceRepoFromImageMetadata({
            containerLabels: container.Labels || {},
            imageLabels: currentImage.Config?.Labels,
            imageRegistryDomain: resolvedImageState.parsedImage.domain,
            imagePath: resolvedImageState.parsedImage.path,
          })?.sourceRepo,
        } as Container);

        if (needsRepair || !hasSameImageReference(containerInStore, refreshedContainer)) {
          containerInStore.image = refreshedContainer.image;
          containerInStore.sourceRepo = refreshedContainer.sourceRepo;
          return;
        }
      }
    }

    // Re-derive digest.watch every cycle — independent of
    // shouldRepairStoredImageReference above, same as isLocalImage and
    // digest.repoDigests further up. A row discovered before the
    // isDigestToWatch default changed from `!isDockerHubDomain(domain)` to
    // "watch when the tag is meaningful" (dd6c4ae37, v1.5.0-rc.17) had
    // `watch: false` written once at discovery and never revisited, so it
    // stayed stuck on the old default forever. resolveContainerImageState
    // already re-reads the live dd.watch.digest label/imgset value ahead of
    // the auto-derived default, so an explicit override still wins; only the
    // stale auto-derived default gets replaced (#1070).
    if (resolvedImageState) {
      containerInStore.image.digest.watch = resolvedImageState.watchDigest;
      refreshStoredLookupImage(
        containerInStore,
        resolvedImageState.resolvedConfig.lookupImage,
        helpers,
      );
    }

    // Keep local digest value populated for digest-watch containers, even when
    // image id/repo digest are unchanged from cached state.
    if (freshDigestRepo !== undefined && containerInStore.image.digest.value === undefined) {
      containerInStore.image.digest.value = freshDigestRepo;
    }
    // A stored anchor that is still among the fresh candidates stays put even
    // when it isn't first: handleDigestWatch re-anchors digest.repo to the
    // candidate that actually matches the registry, and re-deriving it from
    // index 0 here every cycle would undo that and ping-pong the anchor (#669).
    const storedRepoStillValid =
      containerInStore.image.digest.repo !== undefined &&
      freshOrderedRepoDigests !== undefined &&
      freshOrderedRepoDigests.includes(containerInStore.image.digest.repo);
    if (
      (freshDigestRepo !== containerInStore.image.digest.repo && !storedRepoStillValid) ||
      freshImageId !== containerInStore.image.id
    ) {
      containerInStore.image.digest.repo = freshDigestRepo;
      if (freshDigestRepo !== undefined) {
        containerInStore.image.digest.value = freshDigestRepo;
      }
      containerInStore.image.id = freshImageId;
      if (currentImage.Created) {
        containerInStore.image.created = currentImage.Created;
      }
    }

    // Backfill sourceRepo on every cycle when missing, so containers persisted
    // before release-notes support shipped pick up their OCI image labels on
    // the next watch tick — not only when the image id/digest changes.
    if (!containerInStore.sourceRepo) {
      const backfilledResolution = detectSourceRepoFromImageMetadata({
        containerLabels: container.Labels || {},
        imageLabels: currentImage.Config?.Labels,
        imageRegistryDomain: containerInStore.image.registry?.url,
        imagePath: containerInStore.image.name,
      });
      if (backfilledResolution) {
        containerInStore.sourceRepo = backfilledResolution.sourceRepo;
      }
    }
  } catch (error) {
    if (context.requireImageDetails) throw error;
    // Degrade gracefully to cached values, except the registry lookup image:
    // the cached one may be an image-baked redirect, so re-derive it from
    // operator-only sources instead of keeping it.
    reconcileStoredLookupImageWithoutImage(context);
  }
}

/**
 * Fail-closed lookup reconciliation for a cycle where the image inspect
 * failed. The container labels were already filtered of image-baked lookup
 * labels, so labels plus imgset (matched on the stored reference) are the only
 * sources left. Never throws: the caller is degrading to cached values.
 */
function reconcileStoredLookupImageWithoutImage(context: RefreshStoredContainerImageFieldsContext) {
  const { watcher, container, labelOverrides, helpers, containerInStore } = context;
  try {
    if (!containerInStore.image) {
      return;
    }
    const containerLabels: Record<string, string> = container.Labels || {};
    const resolvedLabelOverrides = helpers.resolveLabelsFromContainer(
      containerLabels,
      labelOverrides,
    );
    const storedReference: ParsedDockerImageReference = {
      domain: extractRegistryDomainForMatching(containerInStore.image.registry?.url),
      path: containerInStore.image.name,
      tag: containerInStore.image.tag?.value,
    };
    const matchingImgset = helpers.getMatchingImgsetConfiguration(storedReference);
    const expected = helpers.mergeConfigWithImgset(
      resolvedLabelOverrides,
      matchingImgset,
      containerLabels,
      watcher.configuration.tag,
    ).lookupImage;
    refreshStoredLookupImage(containerInStore, expected, helpers);
  } catch (error: unknown) {
    watcher.log?.debug?.(
      `Unable to reconcile registry lookup image for container ${container.Id}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Re-derive `dependsOn`/`dependsOnSource`/`dependsOnAction` from the
 * container's current labels/compose file. Called on every full discovery
 * and refresh pass (#219) — unlike most other label-derived fields, this one
 * self-heals every watch cycle rather than only on discovery/events, since a
 * recreated container's compose membership can only be re-confirmed here
 * (compose detection needs async file I/O the lightweight Docker-event path
 * can't do).
 */
async function applyContainerDependsOn(
  container: Container,
  labels: Record<string, string>,
  watcher: DockerImageDetailsWatcher,
  dockerContainerName: string,
): Promise<void> {
  const resolution = await resolveContainerDependsOn(labels, dockerContainerName, {
    warn: (message) => watcher.log.warn(message),
    debug: (message) => watcher.log.debug(message),
    detectComposeDependencies: watcher.configuration.composedependencies,
    dockerApi: watcher.dockerApi,
  });
  container.dependsOn = resolution.dependsOn;
  container.dependsOnSource = resolution.dependsOnSource;
  container.dependsOnAction = resolution.dependsOnAction;
}

function getDependencyFields(
  container: Container,
): Pick<Container, 'dependsOn' | 'dependsOnSource' | 'dependsOnAction'> {
  return {
    dependsOn: container.dependsOn,
    dependsOnSource: container.dependsOnSource,
    dependsOnAction: container.dependsOnAction,
  };
}

type AccessGrantFields = Pick<
  Container,
  'actionTriggerInclude' | 'actionTriggerAuto' | 'triggerInclude'
>;

/**
 * Re-derive the update grants (dd.action.include / dd.action.auto, and the
 * triggerInclude mirror of the former) from the labels this pass read. Those
 * labels already have image-inherited grants removed, so a record stored before
 * that filter existed loses a grant it inherited from the image. The labels
 * come back with the fields because the store refills a missing
 * actionTriggerAuto from the stored labels, which would bring the grant back.
 */
function refreshStoredAccessGrants(
  containerInStore: Container,
  labels: Record<string, string>,
): Partial<Container> {
  const resolvedInclude = resolveTriggerLabelValuesPure(labels, 'include');
  const resolvedGrants: AccessGrantFields = {
    actionTriggerInclude: resolvedInclude.action,
    actionTriggerAuto: labels[ddActionAuto],
    triggerInclude: resolvedInclude.mirror,
  };
  const storedLabels = containerInStore.labels;
  const grantsChanged =
    resolvedGrants.actionTriggerInclude !== containerInStore.actionTriggerInclude ||
    resolvedGrants.actionTriggerAuto !== containerInStore.actionTriggerAuto ||
    resolvedGrants.triggerInclude !== containerInStore.triggerInclude;
  const storedLabelsDiffer = OPERATOR_ONLY_LABELS.some(
    (key) => storedLabels?.[key] !== labels[key],
  );
  if (!grantsChanged && !storedLabelsDiffer) {
    return {};
  }
  Object.assign(containerInStore, resolvedGrants, { labels });
  return { ...resolvedGrants, labels };
}

async function refreshContainerAlreadyInStore(context: RefreshContainerAlreadyInStoreContext) {
  const {
    watcher,
    container,
    dockerContainerName,
    labelOverrides,
    helpers,
    runtimeDetailsFromSummary,
    containerInStore,
  } = context;
  watcher.ensureLogger();
  watcher.log.debug(`Container ${containerInStore.id} already in store`);

  // Spec 7.5: this pass re-derives what the watcher declares, so it starts from the
  // declared values of the label-owned fields rather than from any Drydock override
  // the stored record shows. Otherwise an override reads as a change on every pass, and
  // a display-name override stops rename tracking. The effective values go back on the
  // record once the patch below has been written.
  const effectiveLabelOwned = containerInStore.labelOwned
    ? pickLabelOwnedFlat(containerInStore)
    : undefined;
  if (containerInStore.labelOwned) {
    Object.assign(containerInStore, pickLabelOwnedFlat(toDeclaredProjection(containerInStore)));
  }

  const nameBeforeRefresh = containerInStore.name;
  const displayNameBeforeRefresh = containerInStore.displayName;
  refreshContainerIdentityFromSummary(containerInStore, dockerContainerName);
  const identityChanged =
    containerInStore.name !== nameBeforeRefresh ||
    containerInStore.displayName !== displayNameBeforeRefresh;

  applyDockerDeclarativeUpdatePolicy(
    containerInStore,
    container.Labels || {},
    watcher.configuration,
    { logger: watcher.log, containerName: dockerContainerName },
  );
  const accessGrantPatch = refreshStoredAccessGrants(containerInStore, container.Labels || {});
  const dependenciesBeforeRefresh = getDependencyFields(containerInStore);
  await applyContainerDependsOn(
    containerInStore,
    container.Labels || {},
    watcher,
    dockerContainerName,
  );
  const dependenciesAfterRefresh = getDependencyFields(containerInStore);
  const dependenciesChanged =
    JSON.stringify(dependenciesAfterRefresh) !== JSON.stringify(dependenciesBeforeRefresh);

  // Health is read unconditionally (decoupled from shouldInspectContainer /
  // tag-repair gating) so the cron leg is an actual fallback for the
  // events-disconnected/backoff/reconnect-window case, not a no-op in the
  // default watchevents=true steady state (#198). inspectDiscoveredContainer
  // swallows failures and resolves undefined, so only overwrite health when
  // the inspect actually succeeded — a failed inspect degrades gracefully by
  // leaving the previously stored health value untouched.
  const containerInspect = await inspectDiscoveredContainer(watcher, container.Id);
  const healthObserved = containerInspect !== undefined;
  if (containerInspect) {
    containerInStore.health = normalizeContainerHealth(containerInspect.State?.Health?.Status);
  }

  const runtimeDetailsToApply = await resolveRuntimeDetailsForStoredContainer(
    runtimeDetailsFromSummary,
    containerInStore.details,
    containerInspect,
  );
  let detailsChanged = false;
  if (!areRuntimeDetailsEqual(containerInStore.details, runtimeDetailsToApply)) {
    containerInStore.details = runtimeDetailsToApply;
    detailsChanged = true;
  }

  // Reconcile container status from Docker summary (covers events missed during reconnect gaps)
  const statusBeforeReconcile = containerInStore.status;
  reconcileStoredContainerStatus(containerInStore, container.State);
  const statusChanged = containerInStore.status !== statusBeforeReconcile;

  const labelsBeforeRefresh = containerInStore.labels;
  await refreshStoredContainerImageFields({
    requireImageDetails: context.requireImageDetails,
    watcher,
    container,
    dockerContainerName,
    labelOverrides,
    helpers,
    containerInStore,
    containerInspect,
  });

  // Persist the runtime observations this discovery pass owns (name,
  // displayName, health, details, status) the moment they're observed —
  // before the registry lookup that follows in the watch cycle, which can
  // run long enough that a whole-record write at the end would carry a
  // stale copy of whatever this block just refreshed (roadmap 7-STORE,
  // slice 9 / spec 4.3). `image` is deliberately left out here: it's still
  // being resolved by `refreshStoredContainerImageFields` above and by the
  // registry lookup that follows, and lands in the store via the scan
  // patch in `mapContainerToContainerReport` once that settles.
  const runtimeObservationPatch: Partial<Container> = {};
  if (identityChanged) {
    runtimeObservationPatch.name = containerInStore.name;
    runtimeObservationPatch.displayName = containerInStore.displayName;
  }
  if (healthObserved) {
    runtimeObservationPatch.health = containerInStore.health;
    const failingStreak = normalizeHealthFailingStreak(
      containerInspect.State?.Health?.FailingStreak,
    );
    if (failingStreak !== undefined) {
      runtimeObservationPatch.healthFailingStreak = failingStreak;
    }
  }
  if (detailsChanged) {
    runtimeObservationPatch.details = containerInStore.details;
  }
  if (statusChanged) {
    runtimeObservationPatch.status = containerInStore.status;
  }
  if (containerInStore.labels !== labelsBeforeRefresh) {
    runtimeObservationPatch.labels = containerInStore.labels;
  }
  // Compose `depends_on` can only be re-read here, so a compose file edit
  // reaches the store through this patch or not at all.
  if (dependenciesChanged) {
    Object.assign(runtimeObservationPatch, dependenciesAfterRefresh);
  }
  Object.assign(runtimeObservationPatch, accessGrantPatch);
  // The patch carries observed label-derived values, so it updates the declared layer
  // of the label-owned fields and leaves any override in force.
  const persisted =
    Object.keys(runtimeObservationPatch).length > 0
      ? storeContainer.updateContainerFields(
          containerInStore.id,
          runtimeObservationPatch,
          undefined,
          { labelOwned: 'declared' },
        )
      : undefined;
  if (effectiveLabelOwned) {
    Object.assign(
      containerInStore,
      effectiveLabelOwned,
      persisted && pickLabelOwnedFlat(persisted),
    );
    containerInStore.labelOwned = persisted?.labelOwned ?? containerInStore.labelOwned;
  }

  return containerInStore;
}

async function inspectImageForContainer(
  watcher: DockerImageDetailsWatcher,
  containerId: string,
  imageName: string,
) {
  try {
    await watcher.ensureRemoteAuthHeaders();
    return await watcher.dockerApi.getImage(imageName).inspect();
  } catch (error: unknown) {
    throw new Error(
      `Unable to inspect image for container ${containerId}: ${getErrorMessage(error, String(error))}`,
    );
  }
}

async function resolveRuntimeDetailsForDiscoveredContainer(
  runtimeDetailsFromSummary: RuntimeDetails,
  containerInspect: DockerContainerInspectPayload | undefined,
) {
  if (!containerInspect) {
    return runtimeDetailsFromSummary;
  }

  return mergeRuntimeDetails(
    getRuntimeDetailsFromInspect(containerInspect),
    runtimeDetailsFromSummary,
  );
}

async function inspectDiscoveredContainer(
  watcher: DockerImageDetailsWatcher,
  containerId: string,
): Promise<DockerContainerInspectPayload | undefined> {
  try {
    return await watcher.dockerApi.getContainer(containerId).inspect();
  } catch {
    return undefined;
  }
}

function resolveImageReferenceForParsing(
  summaryImageReference: string,
  containerInspect: DockerContainerInspectPayload | undefined,
) {
  if (!summaryImageReference.includes('sha256:')) {
    return summaryImageReference;
  }

  const inspectImageReference = containerInspect?.Config?.Image;
  if (typeof inspectImageReference !== 'string') {
    return summaryImageReference;
  }

  const normalizedInspectImageReference = inspectImageReference.trim();
  if (!normalizedInspectImageReference) {
    return summaryImageReference;
  }

  return normalizedInspectImageReference;
}

function resolveRollbackTag(
  imageReference: string,
  image: DockerImageInspectPayload,
  label: string | undefined,
): string | undefined {
  if (!label || imageReference !== image.Id || image.RepoDigests?.length) return undefined;
  if (label === image.Config?.Labels?.[ddRuntimeRollbackImage]) return undefined;
  const idPrefix = `${image.Id} `;
  if (!label.startsWith(idPrefix)) return undefined;
  const reference = label.slice(idPrefix.length);
  const { tag, digest } = parseImageName(reference);
  return tag && !digest ? reference : undefined;
}

/** The tag a build recreation left on the container, once its inspect and image vouch for it. */
function readVerifiedBuiltReference(
  containerLabels: Record<string, string>,
  containerInspect: DockerContainerInspectPayload | undefined,
  image: DockerImageInspectPayload,
): string | undefined {
  return readBuiltImageTag(
    containerInspect?.Config?.Image,
    image.Id,
    containerLabels[BUILT_IMAGE_REFERENCE_LABEL],
    image.Config?.Labels?.[BUILT_IMAGE_REFERENCE_LABEL],
  );
}

/** Whether two records name the same image, ignoring what a refresh may change on its own. */
function hasSameImageReference(left: Container, right: Container): boolean {
  return (
    left.image.name === right.image.name &&
    left.image.tag.value === right.image.tag.value &&
    left.image.registry.url === right.image.registry.url
  );
}

function resolveContainerImageState(
  context: ResolveContainerImageStateContext,
): ResolvedContainerImageState | undefined {
  const {
    watcher,
    container,
    dockerContainerName,
    labelOverrides,
    image,
    containerInspect,
    helpers,
  } = context;
  const containerLabels: Record<string, string> = container.Labels || {};
  const imageReference = resolveImageReferenceForParsing(container.Image, containerInspect);
  const parsedImage = helpers.resolveImageName(
    readVerifiedBuiltReference(containerLabels, containerInspect, image) ??
      resolveRollbackTag(imageReference, image, containerLabels[ddRuntimeRollbackImage]) ??
      imageReference,
    image,
    dockerContainerName,
  );
  if (!parsedImage) {
    return undefined;
  }

  const resolvedLabelOverrides = helpers.resolveLabelsFromContainer(
    containerLabels,
    labelOverrides,
  );
  const matchingImgset = helpers.getMatchingImgsetConfiguration(parsedImage);
  if (matchingImgset) {
    watcher.ensureLogger();
    watcher.log.debug(`Apply imgset "${matchingImgset.name}" to container ${container.Id}`);
  }

  const resolvedConfig = helpers.mergeConfigWithImgset(
    resolvedLabelOverrides,
    matchingImgset,
    containerLabels,
    watcher.configuration.tag,
  );
  const tagName = helpers.resolveTagName(
    parsedImage,
    image,
    resolvedConfig.inspectTagPath,
    resolvedLabelOverrides.transformTags,
    container.Id,
    resolvedConfig.inspectTagVersionOnly?.toLowerCase() === 'true',
  );
  const transformedTag = transformTag(resolvedConfig.transformTags, tagName);
  const parsedTag = parseSemver(transformedTag);
  const isSemver = parsedTag != null;
  const tagPrecision = classifyTagPrecision(tagName, resolvedConfig.transformTags, parsedTag);
  const repoDigests = getOrderedRepoDigests(
    image,
    getImageReferenceCandidatesFromParsedImage(parsedImage),
  );

  return {
    parsedImage,
    resolvedConfig,
    tagName,
    isSemver,
    tagPrecision,
    watchDigest: isDigestToWatch(
      resolvedConfig.watchDigest,
      parsedImage,
      isSemver,
      tagPrecision,
      tagName,
      container.Image,
      getDefaultDigestWatch(),
    ),
    repoDigest: repoDigests?.[0],
    repoDigests,
  };
}

/**
 * Extract a bare domain from a stored `registry.url`, which may already be a
 * canonicalized URL (e.g. `https://registry-1.docker.io/v2`, produced by
 * `normalizeContainer`/`BaseRegistry.normalizeImageUrl`) rather than a plain
 * domain. Falls back to treating the value as an already-bare domain.
 */
function extractRegistryDomainForMatching(url: string | undefined): string | undefined {
  if (typeof url !== 'string' || url.trim() === '') {
    return undefined;
  }
  if (/^https?:\/\//i.test(url)) {
    try {
      return new URL(url).hostname;
    } catch {
      return undefined;
    }
  }
  return url;
}

/**
 * Re-derive `image.registry.lookupImage` from the labels this pass read, which
 * already have image-baked lookup labels removed. A row stored before that
 * filter existed otherwise keeps the redirect (and the provider picked for it)
 * until the container is recreated. The registry and image name are normalized
 * again only when the lookup image changed, because the provider is chosen from it.
 */
function refreshStoredLookupImage(
  containerInStore: Container,
  lookupImage: string | undefined,
  helpers: DockerImageDetailsHelpers,
) {
  const resolvedLookupImage = lookupImage || undefined;
  if ((containerInStore.image.registry?.lookupImage || undefined) === resolvedLookupImage) {
    return;
  }
  const refreshedContainer = helpers.normalizeContainer({
    ...containerInStore,
    image: {
      ...containerInStore.image,
      registry: { ...containerInStore.image.registry, lookupImage: resolvedLookupImage },
    },
  } as Container);
  containerInStore.image.registry = refreshedContainer.image.registry;
  containerInStore.image.name = refreshedContainer.image.name;
}

function shouldRepairStoredImageReference(containerInStore: Container) {
  const currentTag = containerInStore.image?.tag?.value;
  const hasUnresolvedTag =
    typeof currentTag === 'string' &&
    (currentTag === 'unknown' || currentTag.startsWith('sha256:'));
  // A container first seen before its registry was configured is stamped
  // `image.registry.name: 'unknown'` by normalizeContainer's no-match branch
  // and otherwise never revisits this repair path, so it stays unknown
  // forever unless the container is recreated. Re-running the repair
  // re-derives the registry from the live image inspect, exactly as it
  // already does for the unresolved-tag cases above.
  const hasUnknownRegistry = containerInStore.image?.registry?.name === 'unknown';
  return hasUnresolvedTag || hasUnknownRegistry;
}

function warnWhenUntrackableImage(
  watcher: DockerImageDetailsWatcher,
  dockerContainerName: string,
  isSemver: boolean,
  watchDigest: boolean,
  tagPrecision: TagPrecision,
) {
  if (watchDigest) {
    return;
  }

  if (isSemver && tagPrecision === 'floating') {
    watcher.ensureLogger();
    watcher.log.warn(
      `Tag for container "${dockerContainerName}" looks like a floating version alias (e.g. v3, 1.4). Digest watching is disabled so in-place updates won't be detected. Set dd.watch.digest=true or use a full semver tag (e.g. 1.4.5)`,
    );
    return;
  }

  if (!isSemver) {
    watcher.ensureLogger();
    watcher.log.warn(
      `Image is not a semver and digest watching is disabled so drydock won't report any update for container "${dockerContainerName}". Please review the configuration to enable digest watching for this container or exclude this container from being watched`,
    );
  }
}

const OCI_VERSION_LABEL = 'org.opencontainers.image.version';
const OCI_VERSION_INSPECT_PATH = `Config/Labels/${OCI_VERSION_LABEL}`;

/**
 * Extract the OCI software version label from image inspect labels, with
 * container inspect as a fallback. Empty strings normalize to undefined.
 */
function resolveSoftwareVersion(
  image: DockerImageInspectPayload,
  containerInspect: DockerContainerInspectPayload | undefined,
): string | undefined {
  const imageVersion = image.Config?.Labels?.[OCI_VERSION_LABEL];
  const rawVersion =
    imageVersion !== undefined
      ? imageVersion
      : (getInspectValueByPath(containerInspect, OCI_VERSION_INSPECT_PATH) as string | undefined);
  if (typeof rawVersion !== 'string') {
    return undefined;
  }
  const trimmed = rawVersion.trim();
  return trimmed !== '' ? trimmed : undefined;
}

function removeStaleContainerEntriesWithSameName(
  watcher: DockerImageDetailsWatcher,
  containerToReturn: Container,
) {
  if (typeof containerToReturn.name !== 'string' || containerToReturn.name === '') {
    return;
  }

  const containersWithSameName = storeContainer.getContainers().filter((storedContainer) => {
    const storedContainerName = canonicalizeContainerName(
      typeof storedContainer.name === 'string' ? storedContainer.name : '',
      storedContainer.id,
    );
    return storedContainerName === containerToReturn.name;
  });
  const watcherRegistryState = registry.getState().watcher;
  const currentWatcherSourceKey = getDockerWatcherSourceKey(watcher);
  const currentWatcherAgent = watcher.agent;

  containersWithSameName
    .filter((staleContainer) => staleContainer.id !== containerToReturn.id)
    .filter((staleContainer) => staleContainer.agent === currentWatcherAgent)
    .filter((staleContainer) => {
      if (staleContainer.watcher === watcher.name) {
        return true;
      }

      if (typeof staleContainer.watcher !== 'string' || staleContainer.watcher === '') {
        return false;
      }
      const staleWatcherId = getDockerWatcherRegistryId(
        staleContainer.watcher,
        staleContainer.agent,
      );
      const staleWatcher = watcherRegistryState[staleWatcherId];
      if (!isDockerWatcher(staleWatcher)) {
        return false;
      }

      return getDockerWatcherSourceKey(staleWatcher) === currentWatcherSourceKey;
    })
    .forEach((staleContainer) =>
      storeContainer.deleteContainer(staleContainer.id, {
        ...getRecreateOptions(staleContainer, containerToReturn),
        excludedContainerId: staleContainer.id,
        supersededByContainerId: containerToReturn.id,
      }),
    );
}

/**
 * Add image detail to Container.
 */
export async function addImageDetailsToContainerOrchestration(
  watcher: DockerImageDetailsWatcher,
  container: DockerContainerSummary,
  labelOverrides: ContainerLabelOverrides = {},
  helpers: DockerImageDetailsHelpers,
  options: { requireImageDetails?: boolean } = {},
): Promise<Container | undefined> {
  const containerId = container.Id;
  const dockerContainerName = getContainerName(container);

  // Podman pod infra containers have an empty Image field — skip them
  // to avoid broken API paths like /images//json that trigger 301 crashes
  // in docker-modem's redirect handler (see GitHub issue #182).
  if (!container.Image) {
    return undefined;
  }

  const runtimeDetailsFromSummary = getRuntimeDetailsFromContainerSummary(container);

  // Is container already in store (including ones stuck in an errored state)?
  // Refresh volatile image fields, then return it. refreshContainerAlreadyInStore
  // self-heals broken image references unconditionally via
  // shouldRepairStoredImageReference, so an errored container no longer needs
  // to be routed down the slow first-discovery path just to get repaired.
  const containerInStore = storeContainer.getContainer(containerId);
  if (containerInStore !== undefined) {
    return refreshContainerAlreadyInStore({
      requireImageDetails: options.requireImageDetails,
      watcher,
      container,
      dockerContainerName,
      labelOverrides,
      helpers,
      runtimeDetailsFromSummary,
      containerInStore,
    });
  }

  const image = await inspectImageForContainer(
    watcher,
    containerId,
    getInspectableImageRef(container),
  );
  const containerInspect = await inspectDiscoveredContainer(watcher, containerId);
  const discovered = await buildDiscoveredContainer(
    watcher,
    container,
    labelOverrides,
    helpers,
    image,
    containerInspect,
  );
  if (discovered) removeStaleContainerEntriesWithSameName(watcher, discovered);
  return discovered;
}

export async function buildDiscoveredContainer(
  watcher: DockerImageDetailsWatcher,
  container: DockerContainerSummary,
  labelOverrides: ContainerLabelOverrides,
  helpers: DockerImageDetailsHelpers,
  image: DockerImageInspectPayload,
  containerInspect: DockerContainerInspectPayload | undefined,
): Promise<Container | undefined> {
  const containerId = container.Id;
  const containerLabels = container.Labels || {};
  const dockerContainerName = getContainerName(container);
  const runtimeDetailsFromSummary = getRuntimeDetailsFromContainerSummary(container);
  const resolvedImageState = resolveContainerImageState({
    watcher,
    container,
    dockerContainerName,
    labelOverrides,
    image,
    containerInspect,
    helpers,
  });
  if (!resolvedImageState) {
    return undefined;
  }

  const {
    parsedImage,
    resolvedConfig,
    tagName,
    isSemver,
    tagPrecision,
    watchDigest,
    repoDigest,
    repoDigests,
  } = resolvedImageState;
  const runtimeDetails = await resolveRuntimeDetailsForDiscoveredContainer(
    runtimeDetailsFromSummary,
    containerInspect,
  );
  warnWhenUntrackableImage(watcher, dockerContainerName, isSemver, watchDigest, tagPrecision);
  warnTriggerCategoryScopeChangeIfNeeded(dockerContainerName, resolvedConfig);
  const isLocalImage = await isLocallyBuiltImage(
    watcher.dockerApi,
    image,
    repoDigest !== undefined,
  );

  const containerToReturn = helpers.normalizeContainer({
    id: containerId,
    name: dockerContainerName,
    status: container.State,
    health: normalizeContainerHealth(containerInspect?.State?.Health?.Status),
    healthFailingStreak: normalizeHealthFailingStreak(
      containerInspect?.State?.Health?.FailingStreak,
    ),
    watcher: watcher.name,
    agent: watcher.agent,
    includeTags: resolvedConfig.includeTags,
    excludeTags: resolvedConfig.excludeTags,
    transformTags: resolvedConfig.transformTags,
    tagFamily: resolvedConfig.tagFamily,
    tagPinInfo: resolvedConfig.tagPinInfo,
    tagCeiling: resolvedConfig.tagCeiling,
    tagStops: resolvedConfig.tagStops,
    linkTemplate: resolvedConfig.linkTemplate,
    linkDocTemplate: resolvedConfig.linkDocTemplate,
    linkChangelogTemplate: resolvedConfig.linkChangelogTemplate,
    linkUpstreamTemplate: resolvedConfig.linkUpstreamTemplate,
    portLabel: resolvedConfig.portLabel,
    displayName: getContainerDisplayName(
      dockerContainerName,
      parsedImage.path,
      resolvedConfig.displayName,
    ),
    displayIcon: resolvedConfig.displayIcon,
    actionTriggerInclude: resolvedConfig.actionTriggerInclude,
    actionTriggerExclude: resolvedConfig.actionTriggerExclude,
    notificationTriggerInclude: resolvedConfig.notificationTriggerInclude,
    notificationTriggerExclude: resolvedConfig.notificationTriggerExclude,
    actionTriggerAuto: resolvedConfig.actionTriggerAuto,
    triggerInclude: resolvedConfig.triggerInclude,
    triggerExclude: resolvedConfig.triggerExclude,
    image: {
      id: image.Id,
      registry: {
        name: 'unknown', // Will be overwritten by normalizeContainer
        // Un-prefixed images (e.g. `nginx:1.0`) parse with no domain. The
        // canonical Docker Hub host stands in so the deploy identity is
        // always a non-empty registry URL — matched providers strip
        // `docker.io/` back out at display time.
        url: parsedImage.domain ?? 'docker.io',
        lookupImage: resolvedConfig.lookupImage,
      },
      name: parsedImage.path,
      tag: {
        value: tagName,
        semver: isSemver,
        tagPrecision,
      },
      digest: {
        watch: watchDigest,
        repo: repoDigest,
        repoDigests,
        value: repoDigest,
      },
      // True when the image was built or `docker load`ed locally (no
      // RepoDigests, or no pull Identity under the containerd store) — lets
      // findNewVersion skip a registry lookup that would otherwise 401/404
      // and get counted as a watch error.
      isLocalImage,
      architecture: image.Architecture,
      os: image.Os,
      variant: image.Variant,
      created: image.Created,
      softwareVersion: (() => {
        if (resolvedConfig.inspectTagPath) {
          const fromInspectPath = getSemverTagFromInspectPath(
            image,
            resolvedConfig.inspectTagPath,
            resolvedConfig.transformTags,
          );
          if (fromInspectPath) return fromInspectPath;
        }
        return resolveSoftwareVersion(image, containerInspect);
      })(),
    },
    labels: omitImageInheritedComposeLabels(containerLabels, image.Config?.Labels),
    sourceRepo: detectSourceRepoFromImageMetadata({
      containerLabels,
      imageLabels: image.Config?.Labels,
      imageRegistryDomain: parsedImage.domain,
      imagePath: parsedImage.path,
    })?.sourceRepo,
    details: runtimeDetails,
    result: {
      tag: tagName,
    },
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
  } as Container);
  applyDockerDeclarativeUpdatePolicy(containerToReturn, containerLabels, watcher.configuration, {
    logger: watcher.log,
    containerName: dockerContainerName,
  });
  await applyContainerDependsOn(containerToReturn, containerLabels, watcher, dockerContainerName);
  return containerToReturn;
}

export {
  classifyTagPrecision as testable_classifyTagPrecision,
  getNumericTagShape as testable_getNumericTagShape,
};
