import type { Build } from '../services/builds';
import { imageParts } from './build-display';
import type { ApiContainerInput } from './container-mapper';

export interface BuildUser {
  id: string;
  name: string;
  tag: string;
  /** True when the container runs exactly the image this build made. */
  current: boolean;
}

interface RawContainer {
  id?: string;
  name?: string;
  watcher?: string;
  agent?: string;
  image?: {
    id?: string;
    name?: string;
    tag?: { value?: string };
    registry?: { url?: string };
  };
}

const HUB_HOSTS = new Set(['registry-1.docker.io', 'docker.io', 'index.docker.io']);

function repositoryOf(image: NonNullable<RawContainer['image']>): string {
  const host = (image.registry?.url ?? '').replace(/^https?:\/\//, '').split('/')[0];
  const prefix = host && !HUB_HOSTS.has(host) ? `${host}/` : '';
  return imageParts(`${prefix}${image.name}:x`).repository;
}

/** Containers on the build's host that run the built repository, split by tag. */
export function buildUsers(build: Build, containers: readonly ApiContainerInput[]) {
  const wanted = imageParts(build.tag);
  const same: BuildUser[] = [];
  const other: BuildUser[] = [];
  for (const container of containers as readonly RawContainer[]) {
    const { image } = container;
    if (container.agent || container.watcher !== build.hostName || !image?.name) {
      continue;
    }
    if (repositoryOf(image) !== wanted.repository) {
      continue;
    }
    const user = {
      id: String(container.id),
      name: String(container.name),
      tag: image.tag?.value ?? 'latest',
      current: image.id === build.imageId,
    };
    (user.tag === wanted.tag ? same : other).push(user);
  }
  return { same, other };
}
