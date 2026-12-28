/**
 * What each Docker host can do. Agent hosts are out for now: their Docker API is
 * reached through a bridge that does not allow the build endpoints.
 */
import type Dockerode from 'dockerode';
import logger from '../log/index.js';
import { getErrorMessage } from '../util/error.js';
import { withDeadline } from './deadline.js';
import { DOCKER_REQUEST_MS, pingBuilder } from './docker-api.js';
import type { BuilderKind } from './types.js';

const log = logger.child({ component: 'image-builds' });

export interface HostWatcher {
  type?: string;
  name: string;
  agent?: string;
  dockerApi?: Dockerode;
  isPodman?: boolean;
  ensureRemoteAuthHeaders?(): Promise<void>;
}

interface Capability {
  supported: boolean;
  reason: string | null;
}

export interface HostCapability extends Capability {
  id: string;
  name: string;
  agent: string | null;
  builder: BuilderKind | null;
  inline: Capability;
  git: Capability;
  privateBases: Capability;
  secrets: Capability;
  cancel: Capability;
  push: Capability;
}

export const HOST_REASONS = {
  agent: 'Image builds are not available on agent hosts',
  unreachable: 'Docker on this host did not answer',
  git: 'Git sources need BuildKit',
  privateBases: 'The classic builder pulls base images anonymously',
  secrets: 'Build secrets need BuildKit',
  cancel: 'Podman has no build cancel call, so a running step may finish after a cancel',
  push: 'No configured registry has a login',
} as const;

const YES: Capability = { supported: true, reason: null };

function no(reason: string): Capability {
  return { supported: false, reason };
}

export function listHostWatchers(
  watchers: Record<string, unknown>,
): { id: string; watcher: HostWatcher }[] {
  return Object.entries(watchers)
    .filter(([, watcher]) => (watcher as HostWatcher).type === 'docker')
    .map(([id, watcher]) => ({ id, watcher: watcher as HostWatcher }))
    .sort((first, second) => first.id.localeCompare(second.id));
}

/** Refresh the host's auth headers and ask which builder it has. */
export async function detectBuilder(watcher: HostWatcher): Promise<BuilderKind> {
  return withDeadline(DOCKER_REQUEST_MS, async (signal) => {
    await watcher.ensureRemoteAuthHeaders?.();
    signal.throwIfAborted();
    const builder = await pingBuilder(watcher.dockerApi as Dockerode, signal);
    return watcher.isPodman ? 'classic' : builder;
  });
}

export async function describeHost(
  id: string,
  watcher: HostWatcher,
  canPush: boolean,
): Promise<HostCapability> {
  const host = { id, name: watcher.name, agent: watcher.agent ?? null };
  const unsupported = (reason: string): HostCapability => ({
    ...host,
    ...no(reason),
    builder: null,
    inline: no(reason),
    git: no(reason),
    privateBases: no(reason),
    secrets: no(reason),
    cancel: no(reason),
    push: no(reason),
  });
  if (watcher.agent || !watcher.dockerApi) {
    return unsupported(HOST_REASONS.agent);
  }
  let builder: BuilderKind;
  try {
    builder = await detectBuilder(watcher);
  } catch (error: unknown) {
    log.debug(`Unable to reach the builder of ${id} (${getErrorMessage(error)})`);
    return unsupported(HOST_REASONS.unreachable);
  }
  const buildKit = builder === 'buildkit';
  return {
    ...host,
    ...YES,
    builder,
    inline: YES,
    git: buildKit ? YES : no(HOST_REASONS.git),
    privateBases: buildKit ? YES : no(HOST_REASONS.privateBases),
    secrets: buildKit ? YES : no(HOST_REASONS.secrets),
    cancel: watcher.isPodman ? no(HOST_REASONS.cancel) : YES,
    push: canPush ? YES : no(HOST_REASONS.push),
  };
}
