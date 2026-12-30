import { getErrorMessage } from '../../../util/error.js';
import {
  ddActionAuto,
  ddActionInclude,
  ddRegistryLookupImage,
  ddRegistryLookupUrl,
} from './label.js';

/**
 * Docker merges an image's `LABEL` instructions into the container's labels, so
 * a publisher can bake a label into an image and have it arrive on every
 * deployment of it. Most labels are harmless that way: exclusions, tag filters
 * and notification routing only narrow or inform. The labels below are
 * different. They widen what Drydock does or where it sends requests, so only a
 * value the operator set on the container itself may take effect.
 *
 * `dd.action.include` grants a trigger access and `dd.action.auto` makes it run
 * without a click, so an image baking either would opt every deployment of it
 * into automatic updates.
 */
export const ACCESS_GRANT_LABELS = [ddActionInclude, ddActionAuto] as const;

/**
 * `dd.registry.lookup.image` (and its legacy alias `dd.registry.lookup.url`)
 * point update lookups at a different image than the one deployed. That picks
 * the registry Drydock queries, the provider that supplies the credentials for
 * the query, and the repository whose digest or tag is adopted as the update
 * candidate. An image baking one would decide all three for its own deployments.
 */
const REGISTRY_REDIRECT_LABELS = [ddRegistryLookupImage, ddRegistryLookupUrl] as const;

/** Every label that only counts when the operator set it on the container. */
export const OPERATOR_ONLY_LABELS = [...ACCESS_GRANT_LABELS, ...REGISTRY_REDIRECT_LABELS] as const;

export function hasOperatorOnlyLabels(labels: Record<string, string>): boolean {
  return OPERATOR_ONLY_LABELS.some((key) => labels[key] !== undefined);
}

/**
 * Drop the operator-only labels whose value is the one the image bakes in.
 * A container-level value that differs from the image's wins in Docker's merge
 * and so is the operator's. An identical value can't be told apart from the
 * inherited one, so it is dropped too; the operator re-sets it with a different
 * value or an override. With no image labels to compare, every one is dropped.
 */
export function withoutImageInheritedOperatorLabels(
  labels: Record<string, string>,
  imageLabels: Record<string, string> | undefined,
): Record<string, string> {
  const inherited = OPERATOR_ONLY_LABELS.filter(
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
 * The container's labels with image-inherited operator-only labels removed. The
 * image is read by the reference the container was created from, and only when
 * one of those labels is present. If the image can't be read they are dropped:
 * provenance can't be shown, and the next watch cycle retries.
 */
export async function resolveOperatorAccessLabels(
  labels: Record<string, string>,
  imageRef: string | undefined,
  dependencies: OperatorAccessLabelDependencies,
): Promise<Record<string, string>> {
  if (!hasOperatorOnlyLabels(labels)) {
    return labels;
  }
  if (!imageRef) {
    return withoutImageInheritedOperatorLabels(labels, undefined);
  }
  try {
    const image = (await dependencies.getImage(imageRef).inspect()) as
      | { Config?: { Labels?: Record<string, string> | null } }
      | undefined;
    return withoutImageInheritedOperatorLabels(labels, image?.Config?.Labels ?? {});
  } catch (error: unknown) {
    dependencies.warn(
      `Unable to read the labels of image ${imageRef} (${getErrorMessage(error)}); ignoring ${OPERATOR_ONLY_LABELS.join(', ')} until the image can be inspected`,
    );
    return withoutImageInheritedOperatorLabels(labels, undefined);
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
 * The labels of a container summary with image-inherited operator-only labels removed.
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
