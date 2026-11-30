import type { Container } from '../../model/container.js';
import { getRegistryAuthority } from '../../registries/providers/shared/registryAuthority.js';
import type { RegistryWebhookParseResult, RegistryWebhookReference } from './parsers/types.js';

const DOCKER_HUB_HOST = 'docker.io';
const DOCKER_HUB_ALIASES = new Set([DOCKER_HUB_HOST, 'registry-1.docker.io', 'index.docker.io']);
const HOST_AUTHORITY_PATTERN = /^[a-z0-9.-]+(?::\d{1,5})?$/;

export type RegistryWebhookProvider = RegistryWebhookParseResult['provider'];

interface ProviderHostPolicy {
  /** Registry a payload without an explicit host refers to, when the provider has one. */
  defaultHost?: string;
  allows: (host: string) => boolean;
}

const isAwsRegistryHost = (host: string) =>
  host === 'public.ecr.aws' ||
  host.endsWith('.amazonaws.com') ||
  host.endsWith('.amazonaws.com.cn');

const HOSTED_PROVIDER_POLICIES = {
  dockerhub: { defaultHost: DOCKER_HUB_HOST, allows: (host) => host === DOCKER_HUB_HOST },
  ghcr: { defaultHost: 'ghcr.io', allows: (host) => host === 'ghcr.io' },
  quay: { defaultHost: 'quay.io', allows: (host) => host === 'quay.io' },
  acr: { allows: (host) => host.endsWith('.azurecr.io') },
  ecr: { allows: isAwsRegistryHost },
} satisfies Record<string, ProviderHostPolicy>;

/**
 * A webhook credential is issued for one registry provider, so a payload it
 * authenticates can only name repositories on that provider's registries.
 * Harbor is self-hosted and says nothing about its host, so it covers every
 * registry that no hosted provider owns.
 */
const PROVIDER_HOST_POLICIES: Record<RegistryWebhookProvider, ProviderHostPolicy> = {
  ...HOSTED_PROVIDER_POLICIES,
  harbor: {
    allows: (host) =>
      !Object.values(HOSTED_PROVIDER_POLICIES).some((policy) => policy.allows(host)),
  },
};

/** Canonical `host[:port]` of a registry URL or bare host, with Docker Hub aliases folded together. */
function normalizeRegistryHost(value: string): string | undefined {
  const authority = getRegistryAuthority(value.trim());
  if (!HOST_AUTHORITY_PATTERN.test(authority)) {
    return undefined;
  }
  return DOCKER_HUB_ALIASES.has(authority) ? DOCKER_HUB_HOST : authority;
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
  provider: RegistryWebhookProvider | undefined,
): CanonicalReference | undefined {
  const policy = provider ? PROVIDER_HOST_POLICIES[provider] : undefined;
  const segments = stripTagAndDigest(reference.image.trim().toLowerCase()).split('/');
  const hasExplicitHost = segments.length > 1 && looksLikeRegistryHost(segments[0]);

  let host: string | undefined;
  if (hasExplicitHost) {
    host = normalizeRegistryHost(segments[0]);
    if (!host || (policy && !policy.allows(host))) {
      return undefined;
    }
  } else {
    host = policy ? policy.defaultHost : DOCKER_HUB_HOST;
  }

  const path = normalizeRepositoryPath(
    segments.slice(hasExplicitHost ? 1 : 0).join('/'),
    host ?? '',
  );
  return path === '' ? undefined : { host, path, policy };
}

function getContainerCanonicalImage(
  container: Container,
): { host: string; path: string } | undefined {
  const imageName = container.image?.name;
  if (typeof imageName !== 'string' || imageName.trim() === '') {
    return undefined;
  }
  const registryUrl = container.image?.registry?.url;
  // A container without a registry url is pulled from Docker Hub.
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
 * reference is also limited to that provider's registries.
 */
export function findContainersForImageReferences(
  containers: Container[],
  references: RegistryWebhookReference[],
  provider?: RegistryWebhookProvider,
): Container[] {
  if (containers.length === 0 || references.length === 0) {
    return [];
  }

  const canonicalReferences = references
    .map((reference) => canonicalizeReference(reference, provider))
    .filter((reference): reference is CanonicalReference => reference !== undefined);

  const matchedContainers = new Map<string, Container>();
  for (const container of containers) {
    const image = getContainerCanonicalImage(container);
    if (image && canonicalReferences.some((reference) => referenceMatchesImage(reference, image))) {
      matchedContainers.set(container.id, container);
    }
  }

  return Array.from(matchedContainers.values());
}
