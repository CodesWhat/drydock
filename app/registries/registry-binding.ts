import type { ContainerImage } from '../model/container.js';
import { getRegistryAuthority } from './providers/shared/registryAuthority.js';

type RegistryAuth = { username?: string; password?: string };

interface RegistryComponentCandidate {
  match?: (image: ContainerImage) => boolean;
  getAuthPull?: (target?: { registryUrl?: unknown }) => Promise<RegistryAuth | undefined>;
}

const DOCKER_HUB_AUTHORITY = 'docker.io';
const DOCKER_HUB_HOSTS = new Set([DOCKER_HUB_AUTHORITY, 'index.docker.io', 'registry-1.docker.io']);

function canonicalAuthority(authority: string): string {
  return DOCKER_HUB_HOSTS.has(authority) ? DOCKER_HUB_AUTHORITY : authority;
}

/**
 * Whether the first path segment of a reference is a registry host, by the
 * Docker rule (`splitDockerDomain`): it holds a dot or a port, is `localhost`,
 * or has an uppercase letter. Anything else lives on Docker Hub.
 */
export function isDockerHostSegment(segment: string): boolean {
  return (
    segment.includes('.') ||
    segment.includes(':') ||
    segment === 'localhost' ||
    segment !== segment.toLowerCase()
  );
}

/**
 * The registry a container engine or scanner contacts for an image reference,
 * following the Docker rule in {@link isDockerHostSegment}. Image names are not
 * trusted to keep a host-looking first segment out of that position. The
 * segment is classified with its case intact, because uppercase is itself what
 * makes Docker read it as a host, and returned lowercased since host names are
 * case-insensitive.
 */
export function getReferenceAuthority(reference: string): string {
  const slashIndex = reference.indexOf('/');
  if (slashIndex === -1) {
    return DOCKER_HUB_AUTHORITY;
  }
  const firstSegment = reference.slice(0, slashIndex);
  return isDockerHostSegment(firstSegment) ? firstSegment.toLowerCase() : DOCKER_HUB_AUTHORITY;
}

/**
 * True when the host a reference resolves to is the registry host the image's
 * stored `registry.url` names. Binding a credential to `registry.url` is not
 * enough on its own: the reference is built from the image name too, and a
 * name that starts with a host-looking segment moves the pull elsewhere.
 *
 * Both sides go through `getRegistryAuthority`, so an explicit default port
 * (`:443` on https, `:80` on http) is the same host as the bare name.
 */
export function referenceTargetsRegistry(reference: string, registryUrl: string): boolean {
  const hasRegistryUrl = typeof registryUrl === 'string' && registryUrl.trim() !== '';
  const trimmedUrl = hasRegistryUrl ? registryUrl.trim() : '';
  const registryAuthority = hasRegistryUrl
    ? getRegistryAuthority(trimmedUrl)
    : DOCKER_HUB_AUTHORITY;
  // The reference carries no scheme, so judge its default port by the scheme
  // the stored registry url uses.
  const scheme = /^http:\/\//i.test(trimmedUrl) ? 'http' : 'https';
  const referenceAuthority = getRegistryAuthority(
    `${scheme}://${getReferenceAuthority(reference)}`,
  );
  return canonicalAuthority(referenceAuthority) === canonicalAuthority(registryAuthority);
}

/**
 * Whether a registry component vouches for the image's deployment registry.
 * `image.registry.name` selects the component and `image.registry.url` is
 * where the image is pulled from, and agent inventory and lookup-label mirrors
 * set them independently. Real components always define `match`; callers that
 * hand out a credential require it, and `requireMatch: false` only exists for
 * test doubles that predate it.
 */
export function registryComponentServesImage(
  component: RegistryComponentCandidate | undefined,
  image: ContainerImage,
  { requireMatch = true }: { requireMatch?: boolean } = {},
): boolean {
  if (!component) {
    return false;
  }
  if (typeof component.match !== 'function') {
    return !requireMatch;
  }
  try {
    return component.match(image) === true;
  } catch {
    return false;
  }
}

/**
 * Pull credential for an image, handed over only when the component serves the
 * image's registry. Anything it cannot vouch for pulls anonymously. Pass the
 * `reference` that is actually going to be pulled when it is known: it can name
 * a different host than `registry.url` (a backup written under another
 * registry, a host-looking image name), and the credential follows the
 * reference, not the stored url.
 */
export async function getPullAuthIfServed(
  component: RegistryComponentCandidate,
  image: ContainerImage,
  onWithheld?: () => void,
  reference?: string,
): Promise<RegistryAuth | undefined> {
  if (
    !registryComponentServesImage(component, image, { requireMatch: false }) ||
    (reference !== undefined && !referenceTargetsRegistry(reference, image.registry?.url))
  ) {
    onWithheld?.();
    return undefined;
  }
  // Name the real target so the registry can also refuse a host it is not bound to.
  return component.getAuthPull?.({ registryUrl: image.registry?.url });
}

/**
 * Pull credential for a component the caller already resolved against the
 * image (by name or by `match`), handed over only when the reference being
 * pulled lands on that image's registry host.
 */
export async function getPullAuthForReference(
  component: RegistryComponentCandidate,
  image: ContainerImage,
  reference: string,
  onWithheld?: () => void,
): Promise<RegistryAuth | undefined> {
  if (!referenceTargetsRegistry(reference, image.registry?.url)) {
    onWithheld?.();
    return undefined;
  }
  // Name the real target so the registry can also refuse a host it is not bound to.
  return component.getAuthPull?.({ registryUrl: image.registry?.url });
}
