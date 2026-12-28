import type { Container } from '../../../model/container.js';
import { isTransientDockerApiError } from './docker-helpers.js';
import { ACCESS_GRANT_LABELS, OPERATOR_ONLY_LABELS } from './image-label-provenance.js';

export const SWARM_SERVICE_ID_LABEL = 'com.docker.swarm.service.id';

const STORED_GRANTS = new Set<string>(ACCESS_GRANT_LABELS);
const OPERATOR_ONLY = new Set<string>(OPERATOR_ONLY_LABELS);

/**
 * A container inspect has no service labels, so applying one to the stored record would erase a
 * deploy-only `dd.watch` or tag filter until the next scan. A container's own labels never change,
 * so a stored label the inspect lacks came from the service. Grants and lookup redirects are not
 * carried over, only a fresh service read supplies those.
 */
export function keepSwarmServiceLabels(
  inspectLabels: Record<string, string>,
  storedLabels: Record<string, string> | undefined,
): Record<string, string> {
  if (!inspectLabels[SWARM_SERVICE_ID_LABEL]) {
    return inspectLabels;
  }
  const serviceLabels = Object.entries(storedLabels ?? {}).filter(
    ([key]) => !OPERATOR_ONLY.has(key),
  );
  return { ...Object.fromEntries(serviceLabels), ...inspectLabels };
}

/**
 * A container whose Swarm service could not be read is judged by the service labels the store
 * last saw, so one failed lookup does not drop it. Only labels the listing lacks come from the
 * store: a container or image label is never restored over the image-provenance filtering. Update
 * grants are never taken from the store, the operator may have revoked them since.
 * Transient failures are also reported, so the scan counts as incomplete and keeps the record.
 */
export function restoreStoredServiceLabels<
  T extends { Id: string; Labels: Record<string, string> },
>(
  listed: { Labels?: Record<string, string> }[],
  effective: T[],
  storedContainers: Container[],
  failedServiceLookups: Map<string, unknown>,
) {
  const unreadContainerIds: string[] = [];
  let transientFailures = 0;
  if (failedServiceLookups.size === 0) {
    return { containersWithResolvedLabels: effective, unreadContainerIds, transientFailures };
  }
  const storedById = new Map(storedContainers.map((container) => [container.id, container]));
  const containersWithResolvedLabels = effective.map((container, index) => {
    const serviceId = container.Labels[SWARM_SERVICE_ID_LABEL];
    if (!failedServiceLookups.has(serviceId)) {
      return container;
    }
    const stored = storedById.get(container.Id);
    if (isTransientDockerApiError(failedServiceLookups.get(serviceId))) {
      transientFailures += 1;
      if (stored) {
        unreadContainerIds.push(stored.id);
      }
    }
    // The service id came from these labels, so the listing has some.
    const listedLabels = listed[index].Labels as Record<string, string>;
    const serviceLabels = Object.entries(stored?.labels || {}).filter(
      ([key]) => !Object.hasOwn(listedLabels, key) && !STORED_GRANTS.has(key),
    );
    return { ...container, Labels: { ...Object.fromEntries(serviceLabels), ...container.Labels } };
  });
  return { containersWithResolvedLabels, unreadContainerIds, transientFailures };
}
