import type { Container, ContainerImage } from '../../model/container.js';
import { buildImageReference, cleanRegistryUrl } from '../../registries/image-reference.js';
import {
  referenceTargetsRegistry,
  registryComponentServesImage,
} from '../../registries/registry-binding.js';
import { getLocalImageId } from '../../security/digest.js';
import { withTransientScanState } from '../../security/scan-state.js';
import { getErrorMessage, getErrorStatusCode } from '../../util/error.js';
import { ddRuntimeRecreateId } from '../../watchers/providers/docker/label.js';

type RegistryAuth = { username?: string; password?: string };

interface RegistryComponentLike {
  getImageFullName?: (image: ContainerImage, tagOrDigest: string) => string;
  getAuthPull?: (target?: { registryUrl?: unknown }) => Promise<RegistryAuth | undefined>;
  match?: (image: ContainerImage) => boolean;
}

interface ObjectWithDetails {
  details?: unknown;
  [key: string]: unknown;
}

interface ObjectWithEnv {
  env?: unknown;
  [key: string]: unknown;
}

function hasEnvKey(entry: unknown): entry is { key: string; value: string } {
  return (
    !!entry && typeof entry === 'object' && typeof (entry as { key?: unknown }).key === 'string'
  );
}

const SENSITIVE_KEY_PATTERNS = [
  'PASSWORD',
  'PASSWD',
  'SECRET',
  'TOKEN',
  'API_KEY',
  'APIKEY',
  'PRIVATE_KEY',
  'CREDENTIAL',
  'AUTH',
  'ACCESS_KEY',
  'ACCESSKEY',
  'CLIENTKEY',
  'SIGNINGKEY',
];

// Short tokens that require an exact segment match (split on '_') to prevent
// substring false positives. For example, 'PASS' would otherwise match
// 'COMPASS' or 'BYPASS' under a plain .includes() check. 'KEY' is here for the
// same reason ('MONKEY', 'KEYBOARD'): ENCRYPTION_KEY and LITELLM_MASTER_KEY are
// credentials that no compound pattern above names (#1523).
const SENSITIVE_SEGMENT_PATTERNS = ['PASS', 'PAT', 'KEY'];

// `DD_NOTIFICATION_GITLABPIPELINE_<name>_VARIABLES_<variable>`: the provider
// masks every configured pipeline variable, because they carry deploy keys and
// registry passwords under names no key rule could guess. The flat env key is
// the only shape the configuration view and the dump see, so the provider's
// whole `variables` collection is classified here. The segment right after the
// provider is the trigger name, which may itself be "variables", so the
// collection marker is looked for past it, with a variable name after it.
// Segments follow the trigger loader, which lowercases the key and splits on
// `_` only. getKeyTokens() also splits on camelCase, so a mixed-case
// `GitlabPipeline` or `VariAbles` segment would load as a live variable while
// the tokens read `gitlab`, `pipeline`.
export function isGitlabPipelineVariableKey(key: string): boolean {
  const segments = key
    .toLowerCase()
    .split('_')
    .filter((segment) => segment.length > 0);
  const provider = segments.indexOf('gitlabpipeline');
  if (provider === -1) {
    return false;
  }
  return segments.some(
    (segment, index) =>
      segment === 'variables' && index > provider + 1 && index < segments.length - 1,
  );
}

export function isSensitiveKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (SENSITIVE_KEY_PATTERNS.some((pattern) => upper.includes(pattern))) {
    return true;
  }
  if (isGitlabPipelineVariableKey(key)) {
    return true;
  }
  const segments = upper.split('_');
  return SENSITIVE_SEGMENT_PATTERNS.some((pattern) => segments.includes(pattern));
}

export function hasUrlCredentials(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    // Parsed against a dummy base so scheme-relative values (e.g.
    // "//user:pass@host/path") resolve instead of throwing, since a bare
    // new URL() has no scheme to anchor them.
    const parsed = new URL(value, 'http://redaction.invalid');
    return parsed.username.length > 0 || parsed.password.length > 0;
  } catch {
    return false;
  }
}

export function isSensitiveEnvEntry(entry: {
  key: string;
  value?: unknown;
  sensitive?: unknown;
}): boolean {
  return (
    isSensitiveKey(entry.key) ||
    hasUrlCredentials(entry.value) ||
    // A stored URL credential is already '[REDACTED]', so the value can no longer
    // be re-parsed. The persisted marker is the only record that it was one.
    (entry.sensitive === true && entry.value === REDACTED_ENV_VALUE)
  );
}

export const REDACTED_ENV_VALUE = '[REDACTED]';

/**
 * Details as they are written to the store (#1523): every env entry that
 * `isSensitiveEnvEntry` flags keeps its key but loses its value, and carries
 * `sensitive: true` so a URL-only credential, which can't be re-derived from
 * '[REDACTED]', still shows the reveal control after a read back.
 * Idempotent, so a row that is already redacted, or an already-classified payload
 * from an API response or an agent, comes out the same.
 */
export function redactRuntimeDetailsForStorage<T>(details: T): T {
  if (!details || typeof details !== 'object') {
    return details;
  }

  const detailsWithEnv = details as ObjectWithEnv;
  if (!Array.isArray(detailsWithEnv.env)) {
    return details;
  }

  return {
    ...detailsWithEnv,
    env: detailsWithEnv.env
      .filter((entry) => hasEnvKey(entry))
      .map((entry) =>
        isSensitiveEnvEntry(entry)
          ? { key: entry.key, value: REDACTED_ENV_VALUE, sensitive: true }
          : { key: entry.key, value: entry.value },
      ),
  } as T;
}

function classifyContainerRuntimeDetails<T>(details: T): T {
  if (!details || typeof details !== 'object') {
    return details;
  }

  const detailsWithEnv = details as ObjectWithEnv;
  if (!Array.isArray(detailsWithEnv.env)) {
    return details;
  }

  return {
    ...detailsWithEnv,
    env: detailsWithEnv.env
      .filter((entry) => hasEnvKey(entry))
      .map((entry) => {
        const sensitive = isSensitiveEnvEntry(entry);
        return {
          key: entry.key,
          value: sensitive ? REDACTED_ENV_VALUE : entry.value,
          sensitive,
        };
      }),
  } as T;
}

function classifyContainerRuntimeEnv<T>(container: T): T {
  if (!container || typeof container !== 'object') {
    return container;
  }

  const containerWithDetails = container as ObjectWithDetails;
  if (!containerWithDetails.details) {
    return container;
  }

  const redacted = {
    ...containerWithDetails,
    details: classifyContainerRuntimeDetails(containerWithDetails.details),
  };

  // Re-attach non-enumerable resultChanged so structuredClone-based copies don't
  // silently drop the function that the watcher cron relies on for change detection.
  const src = container as { resultChanged?: unknown };
  if (typeof src.resultChanged === 'function') {
    Object.defineProperty(redacted, 'resultChanged', {
      value: src.resultChanged,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }

  return redacted as T;
}

function classifyContainersRuntimeEnv<T>(containers: T): T {
  if (!Array.isArray(containers)) {
    return containers;
  }

  return containers.map((container) => classifyContainerRuntimeEnv(container)) as T;
}

export const redactContainerRuntimeEnv = classifyContainerRuntimeEnv;
export const redactContainersRuntimeEnv = classifyContainersRuntimeEnv;

/**
 * Spec 7.5: the API and SSE show where each label-owned field comes from
 * (`labelOwnedSources`) and never the declared layer behind it, which only the label
 * override editor endpoint serves. A container with no state is returned as is.
 */
export function projectLabelOwnedForApi<T>(container: T): T {
  if (!container || typeof container !== 'object') {
    return container;
  }
  const { labelOwned, ...rest } = container as { labelOwned?: Container['labelOwned'] };
  return labelOwned === undefined
    ? container
    : ({ ...rest, labelOwnedSources: labelOwned.sources } as T);
}

/**
 * A container as the API serves it: runtime env classified, label-owned state
 * projected, and the in-memory scanning state overlaid while a scan runs.
 */
export function toApiContainer<T>(container: T): T {
  const projected = projectLabelOwnedForApi(classifyContainerRuntimeEnv(container));
  const labels = (projected as Container | undefined)?.labels;
  if (labels && Object.hasOwn(labels, ddRuntimeRecreateId)) {
    const { [ddRuntimeRecreateId]: _recreateId, ...visibleLabels } = labels;
    return withTransientScanState({ ...projected, labels: visibleLabels });
  }
  return withTransientScanState(projected);
}

export function toApiContainers<T>(containers: T): T {
  return Array.isArray(containers)
    ? (containers.map((container) => toApiContainer(container)) as T)
    : containers;
}

export function resolveContainerImageFullName(
  container: Container,
  registryState: Record<string, RegistryComponentLike>,
  tagOverride?: string,
): string {
  const tag = tagOverride || container.image.tag.value;
  const containerRegistry = registryState[container.image.registry.name];
  if (containerRegistry && typeof containerRegistry.getImageFullName === 'function') {
    return containerRegistry.getImageFullName(container.image, tag);
  }
  // No registry component is available — controller mode runs registries on
  // the agents, not the controller. Delegate to the shared buildImageReference
  // helper (same logic as Registry.getImageFullName) so scanners receive a
  // plain image reference: registry.url is the v2 API base
  // (e.g. "https://registry-1.docker.io/v2"), which Trivy would otherwise
  // treat as a literal host, producing "https://https/v2/" DNS failures.
  // See issue #374.
  return buildImageReference(container.image.registry.url, container.image.name, tag);
}

const SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

/**
 * Resolve the references for scanning a container's currently running image.
 * `scanImage` pins the running digest so the scanner inspects the image that is
 * actually running even when the mutable tag has since moved. `pinnedDigest` is
 * undefined when the running image cannot be identified by digest, so a scan of the
 * mutable tag cannot be verified against it. `displayImage`
 * keeps the tag form that is stored on the scan result and compared by the
 * security gate's relative baseline check. A locally built image is pinned by its
 * image id instead, since no registry holds a digest for it.
 */
export function resolveCurrentImageScanTarget(
  container: Container,
  getImageFullName: (container: Container, tagOverride?: string) => string,
): { displayImage: string; scanImage: string; pinnedDigest?: string } {
  const displayImage = getImageFullName(container);
  // A locally built image has no registry copy, so the scan reads it from the Docker engine
  // and its image id is the pin. The reference built from it only names the scan for logs and
  // results; no scanner is ever pointed at it.
  const localImageId = getLocalImageId(container);
  if (localImageId) {
    return {
      displayImage,
      scanImage: getImageFullName(container, localImageId),
      pinnedDigest: localImageId,
    };
  }
  const pinnedDigest = findRegistryPinnedDigest(container);
  const scanImage = pinnedDigest ? getImageFullName(container, pinnedDigest) : displayImage;
  return { displayImage, scanImage, pinnedDigest };
}

/**
 * Repository names a `repo@digest` entry may use for this image: the image name alone, the
 * name under its registry host, and, for a Docker Hub official image, the name without the
 * `library/` prefix the engine drops.
 */
function getImageRepositoryNames(container: Container): Set<string> {
  const name = container.image.name.toLowerCase();
  const names = new Set([name]);
  if (name.startsWith('library/')) {
    names.add(name.slice('library/'.length));
  }
  const host = cleanRegistryUrl(container.image.registry.url).toLowerCase();
  [...names].forEach((repository) => names.add(`${host}/${repository}`));
  return names;
}

/**
 * Reference to verify the running image's cosign signature against. A multi-arch image is
 * signed on its index digest, which the stored repo digests carry, while `digest.value` is the
 * platform manifest the scanner needs. Returns the index-digest reference, or undefined when
 * none of the repo digests belongs to this image's repository (or the image is a local build,
 * which has no registry copy), in which case the scan reference is the one to verify.
 */
export function resolveCurrentImageSignatureReference(
  container: Container,
  getImageFullName: (container: Container, tagOverride?: string) => string,
): string | undefined {
  if (getLocalImageId(container)) {
    return undefined;
  }
  const repoDigests = container.image?.digest?.repoDigests ?? [];
  if (repoDigests.length === 0) {
    return undefined;
  }
  const repositoryNames = getImageRepositoryNames(container);
  for (const entry of repoDigests) {
    const separatorIndex = entry.indexOf('@');
    const digest = separatorIndex === -1 ? entry : entry.slice(separatorIndex + 1);
    if (!SHA256_DIGEST_PATTERN.test(digest)) {
      continue;
    }
    // A bare digest was already filtered to this image's repository when it was stored.
    if (
      separatorIndex !== -1 &&
      !repositoryNames.has(entry.slice(0, separatorIndex).toLowerCase())
    ) {
      continue;
    }
    return getImageFullName(container, digest);
  }
  return undefined;
}

function findRegistryPinnedDigest(container: Container): string | undefined {
  // A registry that omits Docker-Content-Digest leaves the tag in digest.value. The
  // running image's own repo digests still identify it, so pin to one of those.
  const candidates = [
    container.image?.digest?.value,
    ...(container.image?.digest?.repoDigests ?? []),
  ];
  return candidates.find(
    (candidate): candidate is string =>
      typeof candidate === 'string' && SHA256_DIGEST_PATTERN.test(candidate),
  );
}

/** Skip reason for a scan of a container whose running image cannot be identified by digest. */
export const IMAGE_NOT_PINNED_SKIP_REASON = 'image-not-pinned';

/** Human message for the unpinned-scan skip, shared by the API responses and logs. */
export const IMAGE_NOT_PINNED_SKIP_MESSAGE =
  'Security scan skipped: the running image is not pinned by digest, so a scan of its mutable tag could describe a different image';

/**
 * A scan of a mutable tag cannot be verified against the running image, so its result would
 * be discarded after the full scan ran. Returns the skip reason when the container has no
 * pinned digest and is not a local image (a local image is pinned by its image id), so
 * callers can skip before scanning. Undefined when the container can be scanned.
 */
export function getUnpinnedScanSkipReason(container: Container): string | undefined {
  if (getLocalImageId(container) || findRegistryPinnedDigest(container)) {
    return undefined;
  }
  return IMAGE_NOT_PINNED_SKIP_REASON;
}

export async function resolveContainerRegistryAuth(
  container: Container,
  registryState: Record<string, RegistryComponentLike>,
  {
    log,
    sanitizeLogParam,
  }: {
    log: { warn: (message: string) => void };
    sanitizeLogParam: (value: unknown, maxLength?: number) => string;
  },
): Promise<RegistryAuth | undefined> {
  try {
    const containerRegistry = registryState[container.image.registry.name];
    if (containerRegistry && typeof containerRegistry.getAuthPull === 'function') {
      // The scanner contacts the registry named by `image.registry.url`, while the
      // credential comes from the component named by `image.registry.name`. Agent
      // inventory and lookup mirrors can set the two independently, so only hand
      // the credential over when that component actually serves the deployment
      // registry. Anything it cannot vouch for scans anonymously.
      //
      // `match` only looks at `registry.url`, but the scanner contacts the host of
      // the final reference, which also carries `image.name`. A name that opens
      // with a host-looking segment would send the credential to that host, so
      // the reference has to land on the same host as the stored url too.
      if (
        !registryComponentServesImage(containerRegistry, container.image) ||
        !referenceTargetsRegistry(
          resolveContainerImageFullName(container, registryState),
          container.image.registry.url,
        )
      ) {
        log.warn(
          `Registry "${sanitizeLogParam(
            container.image.registry.name,
          )}" does not serve the image registry for container ${sanitizeLogParam(
            container.id,
          )}; scanning without registry credentials`,
        );
        return undefined;
      }
      // Stored registry urls can be agent-reported, so name the real target and
      // let the registry refuse to hand its credential to an unapproved host.
      return await containerRegistry.getAuthPull({ registryUrl: container.image.registry.url });
    }
  } catch (error: unknown) {
    log.warn(
      `Unable to retrieve registry auth for SBOM generation (container=${sanitizeLogParam(
        container.id,
      )}): ${sanitizeLogParam(getErrorMessage(error))}`,
    );
  }
  return undefined;
}

export { getErrorStatusCode };
