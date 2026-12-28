import path from 'node:path';

const SELF_CONTAINER_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export type HostToContainerBindMount = {
  source: string;
  destination: string;
};

export interface DockerApiBindMountInspector {
  getContainer: (containerName: string) => {
    inspect: () => Promise<{
      HostConfig?: {
        Binds?: string[];
      };
    }>;
  };
}

// Docker Desktop on Windows reports host paths as "C:\stacks" in both the bind
// list and the compose labels, which node's posix path helpers read as relative.
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:(?:[\\/]|$)/;
const WINDOWS_DRIVE_BIND_PATTERN = /^([A-Za-z]:[^:]*):([^:]*)(?::.*)?$/;

export function isWindowsDrivePath(candidate: string): boolean {
  return WINDOWS_DRIVE_PATH_PATTERN.test(candidate);
}

/**
 * Normalize a Windows drive path to "C:/dir/sub": forward slashes, upper-case
 * drive letter, dot segments resolved (never above the drive root), no trailing
 * separator except on the root itself.
 */
export function normalizeWindowsDrivePath(candidate: string): string {
  const unified = candidate.replaceAll('\\', '/');
  const drive = unified.charAt(0).toUpperCase();
  const normalizedRest = path.posix.normalize(`/${unified.slice(2)}`);
  const rest = normalizedRest.length > 1 ? normalizedRest.replace(/\/$/, '') : normalizedRest;
  return `${drive}:${rest}`;
}

function windowsPathSegments(normalizedPath: string): string[] {
  return normalizedPath.split('/').filter((segment) => segment !== '');
}

// Compared segment by segment, never by string offset: lower-casing can change a
// string's length ("İ" becomes two code units), which would shift a slice
// taken from the original-case path into the source prefix and past a "..".
function mapWindowsDrivePath(
  composeFilePath: string,
  bindMounts: readonly HostToContainerBindMount[],
): string {
  const composeSegments = windowsPathSegments(normalizeWindowsDrivePath(composeFilePath));
  for (const bindMount of bindMounts) {
    if (!isWindowsDrivePath(bindMount.source)) {
      continue;
    }
    const sourceSegments = windowsPathSegments(bindMount.source);
    const isUnderSource = sourceSegments.every(
      (segment, index) =>
        index < composeSegments.length &&
        composeSegments[index].toLowerCase() === segment.toLowerCase(),
    );
    if (!isUnderSource) {
      continue;
    }
    const relativeSegments = composeSegments.slice(sourceSegments.length);
    return relativeSegments.length === 0
      ? bindMount.destination
      : path.join(bindMount.destination, ...relativeSegments);
  }
  return composeFilePath;
}

export function parseHostToContainerBindMount(
  bindDefinition: string,
): HostToContainerBindMount | null {
  const windowsBind = WINDOWS_DRIVE_BIND_PATTERN.exec(bindDefinition.trim());
  if (windowsBind && isWindowsDrivePath(windowsBind[1])) {
    const destination = windowsBind[2].trim();
    if (!path.isAbsolute(destination)) {
      return null;
    }
    return {
      source: normalizeWindowsDrivePath(windowsBind[1].trim()),
      destination: path.resolve(destination),
    };
  }
  // Docker bind mounts follow "<source>:<destination>[:options]".
  // We only need source + destination; mount options (for example :rw/:ro) are ignored.
  const [sourceRaw, destinationRaw] = bindDefinition.split(':', 2);
  const source = sourceRaw?.trim();
  const destination = destinationRaw?.trim();
  if (!source || !destination) {
    return null;
  }
  if (!path.isAbsolute(source) || !path.isAbsolute(destination)) {
    return null;
  }
  return {
    source: path.resolve(source),
    destination: path.resolve(destination),
  };
}

export function getSelfContainerIdentifier(hostname = process.env.HOSTNAME): string | null {
  const normalizedHostname = hostname?.trim();
  if (!normalizedHostname || !SELF_CONTAINER_IDENTIFIER_PATTERN.test(normalizedHostname)) {
    return null;
  }
  return normalizedHostname;
}

export async function getSelfContainerBindMounts(
  dockerApi: DockerApiBindMountInspector | undefined,
  selfContainerIdentifier = getSelfContainerIdentifier(),
): Promise<HostToContainerBindMount[]> {
  if (!dockerApi || !selfContainerIdentifier) {
    return [];
  }

  const selfContainerInspect = await dockerApi.getContainer(selfContainerIdentifier).inspect();
  const bindDefinitions = selfContainerInspect?.HostConfig?.Binds;
  if (!Array.isArray(bindDefinitions)) {
    return [];
  }

  return bindDefinitions
    .map((bindDefinition) => parseHostToContainerBindMount(bindDefinition))
    .filter((bindMount): bindMount is HostToContainerBindMount => bindMount !== null)
    .sort((left, right) => right.source.length - left.source.length);
}

export function mapComposePathToContainerBindMount(
  composeFilePath: string,
  bindMounts: readonly HostToContainerBindMount[],
): string {
  if (bindMounts.length > 0 && isWindowsDrivePath(composeFilePath)) {
    return mapWindowsDrivePath(composeFilePath, bindMounts);
  }
  if (!path.isAbsolute(composeFilePath) || bindMounts.length === 0) {
    return composeFilePath;
  }
  const normalizedComposeFilePath = path.resolve(composeFilePath);

  for (const bindMount of bindMounts) {
    if (normalizedComposeFilePath === bindMount.source) {
      return bindMount.destination;
    }
    const sourcePrefix = bindMount.source.endsWith(path.sep)
      ? bindMount.source
      : `${bindMount.source}${path.sep}`;
    if (!normalizedComposeFilePath.startsWith(sourcePrefix)) {
      continue;
    }
    const relativeComposePath = path.relative(bindMount.source, normalizedComposeFilePath);
    if (!relativeComposePath || relativeComposePath === '.') {
      return bindMount.destination;
    }
    if (relativeComposePath.split(path.sep)[0] === '..' || path.isAbsolute(relativeComposePath)) {
      continue;
    }
    return path.join(bindMount.destination, relativeComposePath);
  }

  return composeFilePath;
}
