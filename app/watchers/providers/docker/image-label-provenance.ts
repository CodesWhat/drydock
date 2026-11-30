import { getErrorMessage } from '../../../util/error.js';
import { ddActionAuto, ddActionInclude } from './label.js';

/**
 * Labels that switch unattended updating on for a container: `dd.action.include`
 * grants a trigger access and `dd.action.auto` makes it run without a click.
 * Docker merges an image's `LABEL` instructions into the container's labels, so
 * a publisher can bake either one into an image and opt every deployment of it
 * into automatic updates. Only a label the operator set on the container itself
 * may grant that. Exclusions and notification routing only narrow or inform, so
 * they are left alone.
 */
export const ACCESS_GRANT_LABELS = [ddActionInclude, ddActionAuto] as const;

export function hasAccessGrantLabels(labels: Record<string, string>): boolean {
  return ACCESS_GRANT_LABELS.some((key) => labels[key] !== undefined);
}

/**
 * Drop the access-grant labels whose value is the one the image bakes in.
 * A container-level value that differs from the image's wins in Docker's merge
 * and so is the operator's. An identical value can't be told apart from the
 * inherited one, so it is dropped too; the operator re-grants with a different
 * value or an override. With no image labels to compare, every grant is dropped.
 */
export function withoutImageInheritedAccessLabels(
  labels: Record<string, string>,
  imageLabels: Record<string, string> | undefined,
): Record<string, string> {
  const inherited = ACCESS_GRANT_LABELS.filter(
    (key) =>
      labels[key] !== undefined && (imageLabels === undefined || imageLabels[key] === labels[key]),
  );
  if (inherited.length === 0) {
    return labels;
  }
  const operatorLabels = { ...labels };
  for (const key of inherited) {
    delete operatorLabels[key];
  }
  return operatorLabels;
}

interface OperatorAccessLabelDependencies {
  getImage: (imageRef: string) => { inspect: () => Promise<unknown> };
  warn: (message: string) => void;
}

/**
 * The container's labels with image-inherited access grants removed. The image
 * is read by the reference the container was created from, and only when a
 * grant label is present. If the image can't be read the grants are dropped:
 * provenance can't be shown, and the next watch cycle retries.
 */
export async function resolveOperatorAccessLabels(
  labels: Record<string, string>,
  imageRef: string | undefined,
  dependencies: OperatorAccessLabelDependencies,
): Promise<Record<string, string>> {
  if (!hasAccessGrantLabels(labels)) {
    return labels;
  }
  if (!imageRef) {
    return withoutImageInheritedAccessLabels(labels, undefined);
  }
  try {
    const image = (await dependencies.getImage(imageRef).inspect()) as
      | { Config?: { Labels?: Record<string, string> | null } }
      | undefined;
    return withoutImageInheritedAccessLabels(labels, image?.Config?.Labels ?? {});
  } catch (error: unknown) {
    dependencies.warn(
      `Unable to read the labels of image ${imageRef} (${getErrorMessage(error)}); ignoring ${ACCESS_GRANT_LABELS.join(' and ')} until the image can be inspected`,
    );
    return withoutImageInheritedAccessLabels(labels, undefined);
  }
}

/**
 * The reference to inspect for a container's image. The summary `Image` is the
 * tag the container was created with, so after a pull without a recreate it
 * resolves to the newly pulled image rather than the one actually running.
 * `ImageID` pins the running image; fall back to `Image` when it is absent.
 * The image name is still parsed from `Image` / `Config.Image`.
 */
export function getInspectableImageRef(container: { Image: string; ImageID?: unknown }): string {
  return typeof container.ImageID === 'string' && container.ImageID !== ''
    ? container.ImageID
    : container.Image;
}

interface ContainerSummaryWithImage {
  Image: string;
  Labels?: Record<string, string>;
  ImageID?: unknown;
}

/**
 * The labels of a container summary with image-inherited access grants removed.
 * The image is read by ID when the summary has one, since a tag may have moved
 * since the container was created.
 */
export function getOperatorAccessLabels(
  container: ContainerSummaryWithImage,
  watcher: {
    dockerApi: { getImage: (imageRef: string) => { inspect: () => Promise<unknown> } };
    log: { warn: (message: string) => void };
  },
): Promise<Record<string, string>> {
  return resolveOperatorAccessLabels(container.Labels || {}, getInspectableImageRef(container), {
    getImage: (ref) => watcher.dockerApi.getImage(ref),
    warn: (message) => watcher.log.warn(message),
  });
}
