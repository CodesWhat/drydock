const IMMUTABLE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

/**
 * Whether a value is a real content digest. A registry that omits Docker-Content-Digest makes
 * Drydock fall back to the tag as the "digest", and a reference built from that is mutable.
 */
export function isImmutableDigest(value: unknown): value is string {
  return typeof value === 'string' && IMMUTABLE_DIGEST_PATTERN.test(value);
}

/**
 * Whether a scanned reference is pinned to exactly this digest (`repo@sha256:...`, or
 * `repo:tag@sha256:...`). A tag reference, or a missing one, is not.
 */
export function isScannedRefPinnedTo(scannedRef: unknown, digest: unknown): boolean {
  return (
    isImmutableDigest(digest) && typeof scannedRef === 'string' && scannedRef.endsWith(`@${digest}`)
  );
}

type LocalImageRef = { image?: { isLocalImage?: unknown; id?: unknown } } | undefined;

/**
 * The Docker image id of a container's image when that image was built or loaded locally, and
 * so has no copy in any registry. The watcher sets `image.isLocalImage` from the engine's own
 * inspect data: no RepoDigests on the classic store, or no pull identity on the containerd
 * store, where a named image reports `name@digest` in RepoDigests whether it was pulled or
 * not. A digest in the reference therefore proves nothing; this flag does. The image id is the
 * identity of such an image, so it also keys the scan cache and the write-back binding.
 */
export function getLocalImageId(container: LocalImageRef): string | undefined {
  const image = container?.image;
  if (image?.isLocalImage !== true) {
    return undefined;
  }
  return isImmutableDigest(image.id) ? image.id : undefined;
}

type RunningImageRef = { image?: { id?: unknown; digest?: { value?: unknown } } } | undefined;

/**
 * Whether the running image behind a stored container differs from the one a scan started on.
 * The Docker image id is the identity: a watcher normalizing an index digest to its platform
 * digest does not replace the image. The digest only decides when either side has no image id.
 * A digest that appears where none was captured at scan start always counts as a replacement:
 * that scan resolved a mutable tag, so its findings may describe a newer image than the one running.
 */
export function runningImageReplaced(scanned: RunningImageRef, current: RunningImageRef): boolean {
  const scannedDigest = scanned?.image?.digest?.value;
  const currentDigest = current?.image?.digest?.value;
  if (!scannedDigest && currentDigest) {
    return true;
  }
  const scannedId = scanned?.image?.id;
  const currentId = current?.image?.id;
  if (scannedId && currentId) {
    return scannedId !== currentId;
  }
  return scannedDigest !== currentDigest;
}
