import type { Container } from '../../model/container.js';
import { findWatcherDockerApi } from '../../watchers/providers/docker/watcher-docker-api.js';

type ImageLabelsDockerApi = {
  getContainer: (name: string) => { inspect: () => Promise<{ Image?: string }> };
  getImage: (name: string) => { inspect: () => Promise<{ Config?: { Labels?: unknown } }> };
};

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
      const dockerApi = findWatcherDockerApi<ImageLabelsDockerApi>(
        dependencies.getWatchers(),
        container.watcher,
        container.agent ?? undefined,
        ['getContainer', 'getImage'],
      );
      if (!dockerApi) {
        return undefined;
      }
      const spec = await dockerApi.getContainer(container.id).inspect();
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
