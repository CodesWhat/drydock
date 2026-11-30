const COMPOSE_LABEL_PREFIX = 'com.docker.compose.';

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
