import type { Container } from '../model/container.js';
import { getDockerWatcherRegistryId } from '../watchers/providers/docker/container-init.js';
import { getLocalImageId } from './digest.js';
import { type LocalImageSource, LocalImageUnsupportedError } from './local-image-source.js';

type ImageExportDockerApi = {
  getImage: (name: string) => { get: () => Promise<NodeJS.ReadableStream> };
};

function hasImageExportDockerApi(watcher: unknown): watcher is { dockerApi: ImageExportDockerApi } {
  if (!watcher || typeof watcher !== 'object') {
    return false;
  }
  const dockerApi = (watcher as { dockerApi?: Partial<ImageExportDockerApi> }).dockerApi;
  return !!dockerApi && typeof dockerApi.getImage === 'function';
}

function unsupportedSource(imageId: string, message: string): LocalImageSource {
  return {
    imageId,
    exportImage: async () => {
      throw new LocalImageUnsupportedError(message);
    },
  };
}

/**
 * Resolver for the source of a container's locally built image: undefined for an image that
 * has a registry copy, otherwise a source that streams the image out of the watcher's engine.
 * A container on a remote agent gets a source that fails with an explicit message: the agent
 * owns the engine and the controller can't export from it, so the scan is unsupported there
 * rather than a doomed registry pull.
 */
export function createLocalImageSourceResolver(dependencies: {
  getWatchers: () => Record<string, unknown>;
}) {
  return function resolveLocalImageSource(container: Container): LocalImageSource | undefined {
    const imageId = getLocalImageId(container);
    if (!imageId) {
      return undefined;
    }
    if (container.agent) {
      return unsupportedSource(
        imageId,
        `Container ${container.name} runs a locally built image on agent "${container.agent}", which has no registry copy. Drydock cannot export images from an agent, so scanning it is not supported. Push the image to a registry to scan it.`,
      );
    }
    const watcherName = container.watcher;
    const watcher = dependencies.getWatchers()[getDockerWatcherRegistryId(watcherName)];
    if (!hasImageExportDockerApi(watcher)) {
      return unsupportedSource(
        imageId,
        `Container ${container.name} runs a locally built image with no registry copy, but Docker watcher "${watcherName}" has no engine connection to export it from.`,
      );
    }
    const { dockerApi } = watcher;
    return {
      imageId,
      exportImage: () => dockerApi.getImage(imageId).get(),
    };
  };
}
