/**
 * The external images a build was made from, and whether their tags have moved
 * since. Unknown stays unknown: a digest is only recorded when the builder or the
 * local image says what it is.
 */
import type Dockerode from 'dockerode';
import { inspectImage } from './docker-api.js';
import { findExternalImages, type Instruction } from './dockerfile.js';
import type { ResolvedBase } from './events.js';
import { canonicalName, parseReference, sameRepository } from './reference.js';
import {
  getPathScope,
  hasCredentials,
  ownsAuthority,
  type RegistryComponent,
} from './registry-access.js';
import type { BuildBase, BuilderKind } from './types.js';

const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface Platform {
  architecture: string;
  os: string;
}

/** The repo digest the local image called `reference` carries for that repository. */
async function localDigest(
  docker: Dockerode,
  reference: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const image = await inspectImage(docker, reference, signal);
    const match = image?.RepoDigests?.find((entry) => sameRepository(entry, reference));
    const digest = match?.slice(match.indexOf('@') + 1);
    return digest && DIGEST.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

export async function collectBases(
  docker: Dockerode,
  builder: BuilderKind,
  resolved: readonly ResolvedBase[],
  {
    instructions,
    buildArgs,
  }: { instructions: readonly Instruction[]; buildArgs: Readonly<Record<string, string>> },
  signal?: AbortSignal,
): Promise<BuildBase[]> {
  const found =
    builder === 'buildkit'
      ? resolved
      : findExternalImages(instructions, buildArgs).map((reference) => ({
          reference,
          digest: null,
        }));
  const bases = new Map<string, BuildBase>();
  for (const entry of found) {
    signal?.throwIfAborted();
    const parsed = parseReference(entry.reference);
    const reference = canonicalName(entry.reference);
    if (!parsed || !reference) {
      continue;
    }
    const pinned = parsed.digest ?? null;
    const digest = pinned ?? entry.digest ?? (await localDigest(docker, reference, signal));
    bases.set(reference, {
      reference,
      digest,
      current: pinned,
      changed: pinned === null ? null : false,
      checkedAt: null,
    });
  }
  return [...bases.values()];
}

/**
 * The component that may look a reference up: one serving exactly that host, with
 * a login when one is configured. Nothing path-scoped, nothing on an agent.
 */
function findLookupRegistry(
  components: readonly RegistryComponent[],
  host: string,
): RegistryComponent | undefined {
  const serving = components.filter(
    (component) =>
      !component.agent && ownsAuthority(component, host) && getPathScope(component) === '',
  );
  return serving.find(hasCredentials) ?? serving[0];
}

export async function checkBase(
  base: BuildBase,
  components: readonly RegistryComponent[],
  platform: Platform,
): Promise<BuildBase> {
  const reference = parseReference(base.reference);
  // A digest reference cannot move.
  if (!reference || reference.digest !== undefined) {
    return base;
  }
  const checked = { ...base, current: null, changed: null, checkedAt: new Date().toISOString() };
  const component = findLookupRegistry(components, reference.domain);
  if (!component?.normalizeImage || !component.getImageManifestDigest) {
    return checked;
  }
  try {
    const manifest = (await component.getImageManifestDigest(
      component.normalizeImage({
        name: reference.repository,
        registry: { url: reference.domain },
        tag: { value: reference.tag },
        ...platform,
      }),
    )) as { digest?: string; indexDigest?: string; indexUnverified?: boolean };
    const current = manifest.indexDigest ?? manifest.digest ?? null;
    if (current === null || base.digest === null) {
      return { ...checked, current };
    }
    const same = base.digest === manifest.indexDigest || base.digest === manifest.digest;
    // Without the list's digest a multi-platform image cannot be compared.
    return !same && manifest.indexUnverified ? checked : { ...checked, current, changed: !same };
  } catch {
    return checked;
  }
}
