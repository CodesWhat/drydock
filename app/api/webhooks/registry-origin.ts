import logger from '../../log/index.js';
import { sanitizeLogParam } from '../../log/sanitize.js';
import type { Container } from '../../model/container.js';
import { getRegistryAuthority } from '../../registries/providers/shared/registryAuthority.js';
import { getImageForRegistryLookup } from '../../watchers/providers/docker/docker-helpers.js';
import type { RegistryWebhookParseResult, RegistryWebhookReference } from './parsers/types.js';

const DOCKER_HUB_HOST = 'docker.io';
const DOCKER_HUB_ALIASES = new Set([DOCKER_HUB_HOST, 'registry-1.docker.io', 'index.docker.io']);
const HOST_AUTHORITY_PATTERN = /^[a-z0-9.-]+(?::\d{1,5})?$/;

export type RegistryWebhookProvider = RegistryWebhookParseResult['provider'];

interface ProviderHostPolicy {
  /** Registry a payload without an explicit host refers to, when the provider has one. */
  defaultHost?: string;
  /**
   * False when a payload that names no host cannot be tied to one registry, so
   * it matches nothing. Undefined means a host-less payload is accepted.
   */
  acceptsHostless?: boolean;
  allows: (host: string) => boolean;
}

const log = logger.child({ component: 'api.webhooks.registry-origin' });

/** The part of a registry component the origin policy relies on. */
interface RegistryOriginComponent {
  type?: string;
  match?: (image: { registry: { url: string } }) => boolean;
  /** The one registry host this component is bound to, when it knows it. */
  getInstanceHost?: () => string | undefined;
  /** A host the component saw at auth. Advisory: it never scopes the policy, it only feeds the warning. */
  getLearnedInstanceHost?: () => string | undefined;
}

export type RegistryOriginComponents = Record<string, RegistryOriginComponent>;

/** Providers whose own host is fixed, so the policy needs no configured registry. */
const HOSTED_PROVIDER_POLICIES = {
  dockerhub: { defaultHost: DOCKER_HUB_HOST, allows: (host) => host === DOCKER_HUB_HOST },
  ghcr: { defaultHost: 'ghcr.io', allows: (host) => host === 'ghcr.io' },
  quay: { defaultHost: 'quay.io', allows: (host) => host === 'quay.io' },
} satisfies Record<string, ProviderHostPolicy>;

/** Providers that cover whichever registries the operator configured a component for. */
type ConfiguredProvider = Exclude<RegistryWebhookProvider, keyof typeof HOSTED_PROVIDER_POLICIES>;

/**
 * The registry component types each configured provider covers. Distribution
 * notifications come from self-hosted registries (registry:2, GitLab, Gitea,
 * Forgejo, Nexus), so they cover those component types and never Docker Hub,
 * GHCR, Quay or a cloud registry.
 */
const CONFIGURED_PROVIDER_COMPONENT_TYPES: Record<ConfiguredProvider, readonly string[]> = {
  acr: ['acr'],
  ecr: ['ecr'],
  harbor: ['harbor'],
  distribution: ['custom', 'gitlab', 'gitea', 'forgejo', 'nexus', 'artifactory', 'proget'],
};

/** Canonical `host[:port]` of a registry URL or bare host, with Docker Hub aliases folded together. */
function normalizeRegistryHost(value: string): string | undefined {
  const authority = getRegistryAuthority(value.trim());
  if (!HOST_AUTHORITY_PATTERN.test(authority)) {
    return undefined;
  }
  return DOCKER_HUB_ALIASES.has(authority) ? DOCKER_HUB_HOST : authority;
}

/** What the operator sets to pin ACR and ECR webhooks to one registry instance. */
const INSTANCE_PIN_OPTIONS: Partial<
  Record<
    ConfiguredProvider,
    {
      option: string;
      family: string;
      /** The option value that pins a learned host, when the host implies one. */
      valueForHost?: (host: string) => string | undefined;
    }
  >
> = {
  acr: { option: 'LOGINSERVER', family: 'azurecr.io' },
  ecr: {
    option: 'ACCOUNTID',
    family: 'AWS ECR',
    valueForHost: (host) => /^(\d{12})\./.exec(host)?.[1],
  },
};

/** Components already warned about, so the warning is logged once per component. */
const unpinnedComponentsWarned = new WeakSet<object>();

/** The normalized host a component is pinned to, or undefined when it does not know one. */
function getComponentInstanceHost(component: RegistryOriginComponent): string | undefined {
  if (typeof component.getInstanceHost !== 'function') {
    return undefined;
  }
  try {
    const instanceHost = component.getInstanceHost();
    return typeof instanceHost === 'string' ? normalizeRegistryHost(instanceHost) : undefined;
  } catch {
    return undefined;
  }
}

/** The normalized host a component saw at auth, or undefined when it saw none. */
function getComponentLearnedHost(component: RegistryOriginComponent): string | undefined {
  if (typeof component.getLearnedInstanceHost !== 'function') {
    return undefined;
  }
  try {
    const learnedHost = component.getLearnedInstanceHost();
    return typeof learnedHost === 'string' ? normalizeRegistryHost(learnedHost) : undefined;
  } catch {
    return undefined;
  }
}

function warnUnpinnedComponent(
  provider: ConfiguredProvider,
  componentId: string,
  component: RegistryOriginComponent,
): void {
  const pin = INSTANCE_PIN_OPTIONS[provider];
  if (!pin || unpinnedComponentsWarned.has(component)) {
    return;
  }
  unpinnedComponentsWarned.add(component);
  const name = componentId.startsWith(`${provider}.`)
    ? componentId.slice(provider.length + 1)
    : componentId;
  const optionName = `DD_REGISTRY_${provider.toUpperCase()}_${sanitizeLogParam(name).toUpperCase()}_${pin.option}`;
  const learnedHost = getComponentLearnedHost(component);
  const learnedValue = learnedHost === undefined ? undefined : pin.valueForHost?.(learnedHost);
  const suggestion =
    learnedHost !== undefined && learnedValue !== undefined
      ? `${optionName}=${learnedValue} to scope them to ${learnedHost}`
      : `${optionName} to scope them to one registry`;
  log.warn(
    `Registry webhooks for ${sanitizeLogParam(componentId)} accept every ${pin.family} host because no registry instance is pinned. Set ${suggestion}.`,
  );
}

function componentServesHost(
  component: RegistryOriginComponent,
  instanceHost: string | undefined,
  host: string,
): boolean {
  if (typeof component.match !== 'function') {
    return false;
  }
  if (instanceHost !== undefined && instanceHost !== host) {
    return false;
  }
  try {
    // Containers store the provider-normalized registry URL, so ask in that form.
    return component.match({ registry: { url: `https://${host}/v2` } }) === true;
  } catch {
    return false;
  }
}

/**
 * A webhook credential is issued for one registry provider, so a payload it
 * authenticates can only name repositories on that provider's registries. Hub,
 * GHCR and Quay each own one host. ACR, ECR and Harbor span many hosts, and a
 * Harbor payload does not even name its own, so they cover the hosts that a
 * registry component of that type the operator configured matches. For Harbor
 * that is the configured URL. An ACR or ECR component the operator pinned (an
 * ACR `loginserver`, an ECR `accountid`) serves exactly that host. One that is
 * not, a legacy configuration, falls back to its `match`, which accepts the
 * whole Azure or AWS host family, and a one-time warning names the option that
 * pins it (for ECR, with the account AWS reported at auth). Distribution
 * notifications cover the hosts of the configured self-hosted registry
 * components (custom, GitLab, Gitea, Forgejo, Nexus, Artifactory, ProGet), and
 * an event that names no host only resolves while exactly one such component is
 * configured, because the credential cannot tell which registry sent it. A
 * catch-all would let one provider's credential refresh another registry's
 * containers.
 */
function getProviderHostPolicy(
  provider: RegistryWebhookProvider,
  registries: RegistryOriginComponents | undefined,
): ProviderHostPolicy {
  if (!Object.hasOwn(CONFIGURED_PROVIDER_COMPONENT_TYPES, provider)) {
    return HOSTED_PROVIDER_POLICIES[provider as keyof typeof HOSTED_PROVIDER_POLICIES];
  }
  const componentTypes = CONFIGURED_PROVIDER_COMPONENT_TYPES[provider as ConfiguredProvider];
  const components = Object.entries(registries ?? {})
    .filter(([, component]) => componentTypes.includes(component?.type as string))
    .map(([componentId, component]) => {
      const instanceHost = getComponentInstanceHost(component);
      if (instanceHost === undefined) {
        warnUnpinnedComponent(provider as ConfiguredProvider, componentId, component);
      }
      return { component, instanceHost };
    });
  return {
    // The Distribution credential is one per provider, not one per registry, so
    // a host-less event only resolves when a single registry could have sent it.
    ...(provider === 'distribution' ? { acceptsHostless: components.length === 1 } : {}),
    allows: (host) =>
      components.some(({ component, instanceHost }) =>
        componentServesHost(component, instanceHost, host),
      ),
  };
}

function normalizeRepositoryPath(path: string, host: string): string {
  const normalized = path.trim().toLowerCase().replace(/^\/+/, '').replace(/\/+$/, '');
  return host === DOCKER_HUB_HOST && normalized.startsWith('library/')
    ? normalized.slice('library/'.length)
    : normalized;
}

function looksLikeRegistryHost(segment: string): boolean {
  return segment.includes('.') || segment.includes(':') || segment === 'localhost';
}

interface CanonicalReference {
  /** Undefined means any registry the provider policy allows. */
  host?: string;
  path: string;
  policy?: ProviderHostPolicy;
}

function stripTagAndDigest(image: string): string {
  const withoutDigest = image.split('@')[0];
  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
}

function canonicalizeReference(
  reference: RegistryWebhookReference,
  policy: ProviderHostPolicy | undefined,
): CanonicalReference | undefined {
  const segments = stripTagAndDigest(reference.image.trim().toLowerCase()).split('/');
  const hasExplicitHost =
    !reference.hostless && segments.length > 1 && looksLikeRegistryHost(segments[0]);

  let host: string | undefined;
  if (hasExplicitHost) {
    host = normalizeRegistryHost(segments[0]);
    if (!host || (policy && !policy.allows(host))) {
      return undefined;
    }
  } else {
    if (policy?.acceptsHostless === false) {
      return undefined;
    }
    host = policy ? policy.defaultHost : DOCKER_HUB_HOST;
  }

  const path = normalizeRepositoryPath(
    segments.slice(hasExplicitHost ? 1 : 0).join('/'),
    host ?? '',
  );
  return path === '' ? undefined : { host, path, policy };
}

function toCanonicalImage(
  imageName: unknown,
  registryUrl: unknown,
): { host: string; path: string } | undefined {
  if (typeof imageName !== 'string' || imageName.trim() === '') {
    return undefined;
  }
  // An image without a registry url is pulled from Docker Hub.
  const isBlank =
    registryUrl == null || (typeof registryUrl === 'string' && registryUrl.trim() === '');
  let host: string | undefined = DOCKER_HUB_HOST;
  if (!isBlank) {
    host = typeof registryUrl === 'string' ? normalizeRegistryHost(registryUrl) : undefined;
  }
  if (!host) {
    return undefined;
  }
  return { host, path: normalizeRepositoryPath(imageName, host) };
}

/**
 * The registry identities a container answers to: where it is deployed from
 * (`registry.url` + `name`) and, when a lookup label sends its tag lookups to
 * another registry or repository, that one too. A push webhook for the lookup
 * repository is the event that makes the container's candidate change.
 */
function getContainerCanonicalImages(container: Container): { host: string; path: string }[] {
  const images: { host: string; path: string }[] = [];
  const deployed = toCanonicalImage(container.image?.name, container.image?.registry?.url);
  if (deployed) {
    images.push(deployed);
  }
  if (container.image?.registry) {
    const lookup = getImageForRegistryLookup(container.image);
    const lookupImage = toCanonicalImage(lookup.name, lookup.registry?.url);
    if (
      lookupImage &&
      !images.some((image) => image.host === lookupImage.host && image.path === lookupImage.path)
    ) {
      images.push(lookupImage);
    }
  }
  return images;
}

function referenceMatchesImage(
  reference: CanonicalReference,
  image: { host: string; path: string },
): boolean {
  if (reference.path !== image.path) {
    return false;
  }
  if (reference.host !== undefined) {
    return reference.host === image.host;
  }
  return reference.policy?.allows(image.host) === true;
}

/**
 * Match stored containers to webhook references by registry origin and
 * repository path. A reference only matches an image on the same registry, so
 * an equal path on another registry is never refreshed. With a `provider`, the
 * reference is also limited to that provider's registries, which for ACR, ECR
 * and Harbor means the configured `registries` components of that type.
 */
export function findContainersForImageReferences(
  containers: Container[],
  references: RegistryWebhookReference[],
  provider?: RegistryWebhookProvider,
  registries?: RegistryOriginComponents,
): Container[] {
  if (containers.length === 0 || references.length === 0) {
    return [];
  }

  const policy = provider ? getProviderHostPolicy(provider, registries) : undefined;
  const canonicalReferences = references
    .map((reference) => canonicalizeReference(reference, policy))
    .filter((reference): reference is CanonicalReference => reference !== undefined);

  const matchedContainers = new Map<string, Container>();
  for (const container of containers) {
    const matches = getContainerCanonicalImages(container).some((image) =>
      canonicalReferences.some((reference) => referenceMatchesImage(reference, image)),
    );
    if (matches) {
      matchedContainers.set(container.id, container);
    }
  }

  return Array.from(matchedContainers.values());
}
