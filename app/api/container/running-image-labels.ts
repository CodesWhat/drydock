import type { Container } from '../../model/container.js';
import { getDockerWatcherRegistryId } from '../../watchers/providers/docker/container-init.js';

type ImageLabelsDockerApi = {
  getContainer: (name: string) => { inspect: () => Promise<{ Image?: string }> };
  getImage: (name: string) => { inspect: () => Promise<{ Config?: { Labels?: unknown } }> };
};

function hasImageLabelsDockerApi(watcher: unknown): watcher is { dockerApi: ImageLabelsDockerApi } {
  if (!watcher || typeof watcher !== 'object') {
    return false;
  }
  const dockerApi = (watcher as { dockerApi?: Partial<ImageLabelsDockerApi> }).dockerApi;
  return (
    !!dockerApi &&
    typeof dockerApi.getContainer === 'function' &&
    typeof dockerApi.getImage === 'function'
  );
}

/**
 * Reader for the labels of the image a running container was created from, found
 * by image ID (a tag can have moved since). Resolves undefined when there is no
 * local watcher for the container or either inspect fails, so callers can tell
 * "could not read" apart from "no labels".
 */
export function createRunningImageLabelsReader(dependencies: {
  getWatchers: () => Record<string, unknown>;
}) {
  return async function readRunningImageLabels(
    container: Container,
  ): Promise<Record<string, string> | undefined> {
    try {
      const watcherId = getDockerWatcherRegistryId(container.watcher, container.agent ?? undefined);
      const watcher = dependencies.getWatchers()[watcherId];
      if (!hasImageLabelsDockerApi(watcher)) {
        return undefined;
      }
      const { dockerApi } = watcher;
      const spec = await dockerApi.getContainer(container.name).inspect();
      const imageId = spec?.Image;
      if (!imageId) {
        return undefined;
      }
      const image = await dockerApi.getImage(imageId).inspect();
      const labels = image?.Config?.Labels;
      if (labels === null || labels === undefined) {
        return {};
      }
      return typeof labels === 'object' ? (labels as Record<string, string>) : undefined;
    } catch {
      return undefined;
    }
  };
}
