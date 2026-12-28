import { IMAGE_ID, parseReference } from './reference.js';

export const BUILT_IMAGE_REFERENCE_LABEL = 'dd.runtime.build.image';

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
