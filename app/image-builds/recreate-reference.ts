import { IMAGE_ID, parseReference } from './reference.js';

export const BUILT_IMAGE_REFERENCE_LABEL = 'dd.runtime.build.image';

/**
 * An image ID as operation and audit versions record it: `sha256:` and 12 hex digits. It
 * fits where a tag does, and the colon keeps it from reading as one.
 */
export function shortImageId(imageId: string): string {
  return imageId.slice(0, 19);
}

/** Restore the configured tag of a container created by immutable local image ID. */
export function readBuiltImageTag(
  configuredImage: string | undefined,
  imageId: string,
  containerLabel: string | undefined,
  bakedLabel: string | undefined,
): string | undefined {
  if (
    !containerLabel ||
    containerLabel === bakedLabel ||
    configuredImage !== imageId ||
    !IMAGE_ID.test(imageId)
  ) {
    return undefined;
  }
  const prefix = `${imageId} `;
  if (!containerLabel.startsWith(prefix)) {
    return undefined;
  }
  const tag = containerLabel.slice(prefix.length);
  const parsed = parseReference(tag);
  return parsed?.tag && !parsed.digest ? tag : undefined;
}
