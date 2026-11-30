import type { ContainerImage } from '../model/container.js';
import { getRegistryAuthority } from './providers/shared/registryAuthority.js';

type RegistryAuth = { username?: string; password?: string };

interface RegistryComponentCandidate {
  match?: (image: ContainerImage) => boolean;
  getAuthPull?: () => Promise<RegistryAuth | undefined>;
}

const DOCKER_HUB_AUTHORITY = 'docker.io';
const DOCKER_HUB_HOSTS = new Set([DOCKER_HUB_AUTHORITY, 'index.docker.io', 'registry-1.docker.io']);

function canonicalAuthority(authority: string): string {
  return DOCKER_HUB_HOSTS.has(authority) ? DOCKER_HUB_AUTHORITY : authority;
}

/**
 * The registry a container engine or scanner contacts for an image reference,
 * following the Docker rule: the first path segment is a host when it holds a
 * dot or a port, or is `localhost`. Anything else lives on Docker Hub. Image
 * names are not trusted to keep a dotted first segment out of that position.
 */
export function getReferenceAuthority(reference: string): string {
  const slashIndex = reference.indexOf('/');
  if (slashIndex === -1) {
    return DOCKER_HUB_AUTHORITY;
  }
  const firstSegment = reference.slice(0, slashIndex).toLowerCase();
  const isHost =
    firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost';
  return isHost ? firstSegment : DOCKER_HUB_AUTHORITY;
}

/**
 * True when the host a reference resolves to is the registry host the image's
 * stored `registry.url` names. Binding a credential to `registry.url` is not
 * enough on its own: the reference is built from the image name too, and a
 * name that starts with a host-looking segment moves the pull elsewhere.
 */
export function referenceTargetsRegistry(reference: string, registryUrl: string): boolean {
  const registryAuthority =
    typeof registryUrl === 'string' && registryUrl.trim() !== ''
      ? getRegistryAuthority(registryUrl.trim())
      : DOCKER_HUB_AUTHORITY;
  return (
    canonicalAuthority(getReferenceAuthority(reference)) === canonicalAuthority(registryAuthority)
  );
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
 * image's registry. Anything it cannot vouch for pulls anonymously.
 */
export async function getPullAuthIfServed(
  component: RegistryComponentCandidate,
  image: ContainerImage,
  onWithheld?: () => void,
): Promise<RegistryAuth | undefined> {
  if (!registryComponentServesImage(component, image, { requireMatch: false })) {
    onWithheld?.();
    return undefined;
  }
  return component.getAuthPull?.();
}
