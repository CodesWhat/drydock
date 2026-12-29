import { hostname } from 'node:os';
import type Dockerode from 'dockerode';
import { type Container, isRollbackContainerName } from '../model/container.js';
import { isSelfContainerImage } from '../model/update-eligibility.js';
import { probeSelfContainerIdentity } from '../triggers/providers/docker/SelfContainerIdentity.js';
import { withDeadline } from './deadline.js';
import {
  DOCKER_REQUEST_MS,
  inspectBuildContainer,
  inspectImage,
  readBuildContainerReference,
} from './docker-api.js';
import { badRequest, conflict, notFound, unsupported } from './errors.js';
import type { HostWatcher } from './hosts.js';
import { canonicalName, IMAGE_ID, parseReference } from './reference.js';
import type { BuildRecord } from './types.js';

const CONTAINER_ID = /^[a-f0-9]{64}$/;
const RUNTIME_ID = /^[a-f0-9]{12,64}$/;

interface RecreateTarget {
  id: string;
  name: string;
  previousImageId: string;
}

export interface BuildRecreatePlan {
  buildId: string;
  hostId: string;
  tag: string;
  imageId: string;
  targets: RecreateTarget[];
}

function isDrydockOrAgentImage(repository: string | undefined): boolean {
  return isSelfContainerImage(repository) || repository === 'codeswhat/portwing';
}

/** True when the container is the one this process is running in. */
function isOwnRuntime(live: Dockerode.ContainerInspectInfo, runtimeHostname: string): boolean {
  return (
    live.Config.Hostname === runtimeHostname ||
    (RUNTIME_ID.test(runtimeHostname) && live.Id.startsWith(runtimeHostname))
  );
}

function validateTargetRole(
  live: Dockerode.ContainerInspectInfo,
  reference: string,
  runtimeHostname: string,
): void {
  const configured = parseReference(reference);
  if (
    isDrydockOrAgentImage(configured?.repository) ||
    live.Config.Labels?.['dd.update.mode'] === 'infrastructure' ||
    isOwnRuntime(live, runtimeHostname)
  ) {
    throw unsupported(
      'Drydock, its agents and supporting infrastructure cannot be recreated from a build',
    );
  }
}

/**
 * A host-UTS container wears the host's mutable name, so failing to match it proves nothing.
 * Only finding this process in another container, by its ID, does.
 */
async function assertProvablyNotOwnRuntime(
  docker: Dockerode,
  live: Dockerode.ContainerInspectInfo,
  runtimeHostname: string,
): Promise<void> {
  if (live.HostConfig?.UTSMode !== 'host') {
    return;
  }
  const api = docker as unknown as Parameters<typeof probeSelfContainerIdentity>[0];
  // An ID match on the target itself was already refused, so a match here is another container.
  if ((await probeSelfContainerIdentity(api, runtimeHostname)).status !== 'found') {
    throw unsupported(
      "A selected container uses the host UTS namespace and Drydock can't prove it isn't Drydock itself, so it can't be recreated from a build",
    );
  }
}

async function readTarget(
  docker: Dockerode,
  container: Container,
  tag: string,
  imageId: string,
  signal: AbortSignal,
): Promise<RecreateTarget> {
  const live = await inspectBuildContainer(docker, container.id, signal);
  if (live?.Id !== container.id || live.Name !== `/${container.name}`) {
    throw conflict('A selected container changed identity or no longer exists');
  }
  const reference = await readBuildContainerReference(docker, live, signal);
  const runtimeHostname = hostname();
  validateTargetRole(live, reference, runtimeHostname);
  await assertProvablyNotOwnRuntime(docker, live, runtimeHostname);
  if (canonicalName(reference) !== tag) {
    throw conflict('A selected container no longer uses the built tag');
  }
  if (
    live.State.Status !== 'running' ||
    !IMAGE_ID.test(live.Image) ||
    live.Image !== container.image.id
  ) {
    throw conflict('A selected container is no longer running its recorded image');
  }
  if (live.Image === imageId) {
    throw conflict('A selected container already runs the built image');
  }
  return { id: live.Id, name: container.name, previousImageId: live.Image };
}

/** Read-only preflight. Revalidate under the update locks before the first restart. */
export async function validateBuildRecreate(
  build: BuildRecord,
  host: HostWatcher & { dockerApi: Dockerode },
  containerIds: readonly string[],
  getContainer: (id: string) => Container | undefined,
): Promise<BuildRecreatePlan> {
  const { imageId } = build;
  const tag = canonicalName(build.tag);
  if (build.status !== 'succeeded' || !imageId || !IMAGE_ID.test(imageId) || !tag) {
    throw conflict('The build has no usable result to recreate from');
  }
  if (containerIds.length === 0 || containerIds.some((id) => !CONTAINER_ID.test(id))) {
    throw badRequest('Select at least one full Docker container ID');
  }
  const containers = [...new Set(containerIds)].map((id) => {
    const container = getContainer(id);
    if (container?.id !== id) {
      throw notFound('Selected container');
    }
    if (
      container.agent ||
      container.watcher !== host.name ||
      isRollbackContainerName(container.name)
    ) {
      throw conflict('A selected container is ineligible on the build host');
    }
    return container;
  });
  const { dockerApi } = host;
  return withDeadline(DOCKER_REQUEST_MS, async (signal) => {
    await host.ensureRemoteAuthHeaders?.();
    signal.throwIfAborted();
    const targets: RecreateTarget[] = [];
    for (const container of containers) {
      targets.push(await readTarget(dockerApi, container, tag, imageId, signal));
    }
    if ((await inspectImage(dockerApi, imageId, signal))?.Id !== imageId) {
      throw conflict('The built image is no longer on the host');
    }
    if ((await inspectImage(dockerApi, build.tag, signal))?.Id !== imageId) {
      throw conflict('The tag no longer points to the built image');
    }
    return { buildId: build.id, hostId: build.hostId, tag: build.tag, imageId, targets };
  });
}
