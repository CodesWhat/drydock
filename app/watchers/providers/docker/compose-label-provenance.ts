const COMPOSE_LABEL_PREFIX = 'com.docker.compose.';

// Labels Compose sets on a container it creates and never on an image it
// builds (a build only stamps project and service).
const COMPOSE_CONTAINER_ONLY_LABELS = [
  'config-hash',
  'container-number',
  'oneoff',
  'depends_on',
  'image',
].map((name) => `${COMPOSE_LABEL_PREFIX}${name}`);

function hasComposeContainerEvidence(
  labels: Record<string, string>,
  imageLabels: Record<string, string>,
): boolean {
  return COMPOSE_CONTAINER_ONLY_LABELS.some(
    (key) => Object.hasOwn(labels, key) && imageLabels[key] !== labels[key],
  );
}

/**
 * Container labels without the Compose labels the container only has because its
 * image bakes them in.
 *
 * Docker merges an image's `LABEL`s into the container's labels, so a published
 * image can claim any Compose project and service. Those labels name the
 * workload a container belongs to (backup history, update policy retention,
 * compose-file lookups), so one an image author chose must not count as Compose
 * placing the container there. A Compose label whose value equals the image's
 * own is attributed to the image and dropped; a label the deployment set to a
 * different value, or one the image doesn't carry, is kept. Labels outside the
 * `com.docker.compose.` namespace are never touched.
 *
 * `docker compose build` stamps project and service onto the image it builds,
 * so a service running its own built image has container values equal to the
 * image's. That container is told apart by a container-only Compose label
 * (config-hash, container-number, oneoff, ...) carrying a value the image
 * doesn't, which an image that merely bakes labels in can't supply without
 * also matching it. With that evidence every Compose label is kept.
 *
 * Returns the input object itself when nothing is dropped.
 */
export function omitImageInheritedComposeLabels(
  containerLabels: Record<string, string> | undefined,
  imageLabels: Record<string, string> | undefined,
): Record<string, string> {
  const labels = containerLabels ?? {};
  if (!imageLabels) {
    return labels;
  }
  if (hasComposeContainerEvidence(labels, imageLabels)) {
    return labels;
  }
  const inheritedKeys = Object.keys(labels).filter(
    (key) => key.startsWith(COMPOSE_LABEL_PREFIX) && imageLabels[key] === labels[key],
  );
  if (inheritedKeys.length === 0) {
    return labels;
  }
  const inherited = new Set(inheritedKeys);
  return Object.fromEntries(Object.entries(labels).filter(([key]) => !inherited.has(key)));
}

/**
 * Container labels without the Compose ones a previously recorded label set
 * doesn't carry. A container's labels never change after it is created, so
 * when a stored record lacks a Compose label the live inspect reports, the
 * watcher dropped it as image-inherited. Docker events only have the merged
 * inspect set (no image labels), so they follow the record rather than
 * re-adding it. A record with no label set yet (`undefined`) is left alone.
 */
export function omitComposeLabelsMissingFrom(
  labels: Record<string, string>,
  recordedLabels: Record<string, string> | undefined,
): Record<string, string> {
  if (!recordedLabels) {
    return labels;
  }
  const missingKeys = Object.keys(labels).filter(
    (key) => key.startsWith(COMPOSE_LABEL_PREFIX) && !Object.hasOwn(recordedLabels, key),
  );
  if (missingKeys.length === 0) {
    return labels;
  }
  const missing = new Set(missingKeys);
  return Object.fromEntries(Object.entries(labels).filter(([key]) => !missing.has(key)));
}
