/**
 * A locally built image, read from the Docker engine that holds it. Such an image has no
 * registry copy, so the scanners run against an archive of it instead of a registry reference.
 */
export interface LocalImageSource {
  /** Docker image id (`sha256:...`), which identifies the image and keys its scan cache. */
  imageId: string;
  /** Opens the engine's `docker save` tar stream for the image. Rejects when it can't be read. */
  exportImage: () => Promise<NodeJS.ReadableStream>;
}

/**
 * The image can't be exported because no engine reachable from here holds it (it lives on a
 * remote agent, or the watcher has no engine connection). The message is meant to be shown as is.
 */
export class LocalImageUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalImageUnsupportedError';
  }
}
