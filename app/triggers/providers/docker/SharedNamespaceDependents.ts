import { hostname as getRuntimeHostname } from 'node:os';
import { containerStopArgs } from '../../../agent/portwing-request-timeout.js';
import {
  getNetworkNamespaceReference,
  NETWORK_NAMESPACE_PREFIX,
} from '../../../docker/network-namespace.js';
import {
  PostStartUninspectableError,
  verifyContainerStillRunning,
} from '../../../updates/post-start-liveness.js';
import { getErrorMessage } from '../../../util/error.js';
import { mapWithDockerWatchConcurrency } from '../../../watchers/providers/docker/watch-concurrency.js';
import { isDockerReadTimeout, readWithDeadline, retryStalledRead } from './docker-read-deadline.js';
import { isDrydockImageReference } from './SelfContainerIdentity.js';

/**
 * Containers that borrow another container's namespace or volumes
 * (network, PID or IPC mode `container:<id>`, which Compose writes for
 * `service:<name>`, or `volumes_from`) hold a reference to the owner's
 * container ID. Recreating the owner mints a new ID, so the borrower keeps
 * pointing at the removed container: it loses the namespace (which died with
 * the owner, so a plain restart fails with "joining network namespace of
 * container: No such container") or keeps the old container's volume mounts.
 * The borrower has to be recreated with the reference rewritten to the new
 * owner.
 */

type SharedNamespaceLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

const NAMESPACE_MODES = ['NetworkMode', 'PidMode', 'IpcMode'] as const;

type HostConfigLike = {
  NetworkMode?: string;
  PidMode?: string;
  IpcMode?: string;
  VolumesFrom?: string[] | null;
  [key: string]: unknown;
};

export type SharedNamespaceContainerSpec = {
  Id: string;
  Name: string;
  HostConfig?: HostConfigLike;
  State?: { Running?: boolean; Restarting?: boolean; ExitCode?: number; StartedAt?: string };
  RestartCount?: number;
  Config?: { Image?: string; Hostname?: string; Env?: string[]; [key: string]: unknown };
  /** Set on a borrower that was running before its owner stopped, and must be started again. */
  startAfterRecreate?: boolean;
  [key: string]: unknown;
};

type SharedNamespaceInspectApi<T> = {
  getContainer: (identifier: string) => {
    inspect: () => Promise<T>;
  };
};

type ListedContainer = {
  Id: string;
  Names?: string[];
  HostConfig?: Pick<HostConfigLike, 'NetworkMode'>;
};

type SharedNamespaceDockerApi = SharedNamespaceInspectApi<SharedNamespaceContainerSpec> & {
  listContainers: (options: { all: boolean }) => Promise<ListedContainer[]>;
};

type RecreateDependent = (
  dependentSpec: SharedNamespaceContainerSpec,
  hostConfig: HostConfigLike,
) => Promise<{ id: string }>;

export type SharedNamespaceRecreateResult = {
  /** One message per borrower that could not be recreated or was skipped. */
  failures: string[];
  /** One message per container that could not be read, so it may or may not be a borrower. */
  unchecked: string[];
};

const MIN_ABBREVIATED_ID_LENGTH = 12;

function matchesContainerId(reference: string, id: string): boolean {
  return (
    reference === id || (reference.length >= MIN_ABBREVIATED_ID_LENGTH && id.startsWith(reference))
  );
}

function matchesContainer(
  reference: string,
  spec: { Id: string; Name: string },
): 'id' | 'name' | undefined {
  if (matchesContainerId(reference, spec.Id)) {
    return 'id';
  }
  return reference === spec.Name.replace(/^\//, '') ? 'name' : undefined;
}

/** Describe borrowers left behind without attempting to reconnect them. */
export async function describeNetworkSharers(
  dockerApi: Partial<Pick<SharedNamespaceDockerApi, 'listContainers'>> | undefined,
  owner: { Id: string; Name: string },
  record?: SharerRecord,
): Promise<string> {
  const matchNetwork = (hostConfig: Pick<HostConfigLike, 'NetworkMode'> | undefined) => {
    const reference = getNetworkNamespaceReference(hostConfig?.NetworkMode);
    return reference === undefined ? undefined : matchesContainer(reference, owner);
  };
  const describePossibleSharers = (names: string[]) =>
    names.length
      ? `; containers that may still use the old network namespace: ${names.join(', ')}`
      : '';

  if (dockerApi?.listContainers) {
    try {
      const listed = await readWithDeadline(
        dockerApi.listContainers({ all: true }),
        'container listing',
      );
      const names: Record<'id' | 'name', string[]> = { id: [], name: [] };
      for (const { Id, Names, HostConfig } of listed) {
        const match = matchNetwork(HostConfig);
        if (match) {
          names[match].push(
            Names?.[0]?.replace(/^\//, '') ?? Id.slice(0, MIN_ABBREVIATED_ID_LENGTH),
          );
        }
      }
      const confirmed = names.id.length
        ? `; containers still referencing the old network namespace: ${names.id.join(', ')}`
        : '';
      // A name can also be used to join the replacement.
      return confirmed + describePossibleSharers(names.name);
    } catch {
      // The earlier snapshot can still name the containers that were using it.
    }
  }
  const names = [...(record?.sharers.values() ?? [])]
    .filter(({ HostConfig }) => matchNetwork(HostConfig))
    .map(({ Name }) => Name.replace(/^\//, ''));
  return describePossibleSharers(names);
}

function isContainerGoneError(error: unknown): boolean {
  return (error as { statusCode?: unknown } | undefined)?.statusCode === 404;
}

/**
 * Inspect a listed container, retrying once. Returns undefined when it was
 * removed since the list, so it cannot be a borrower any more. Any other error
 * leaves that unknown and is thrown. One that never answers is asked
 * `stallAttempts` times.
 */
async function inspectListedContainer<T>(
  dockerApi: SharedNamespaceInspectApi<T>,
  id: string,
  stallAttempts = 1,
): Promise<T | undefined> {
  const inspect = async () => {
    const handle = await dockerApi.getContainer(id);
    return retryStalledRead(() => handle.inspect(), 'inspect', stallAttempts);
  };
  try {
    try {
      return await inspect();
    } catch (error: unknown) {
      if (isContainerGoneError(error)) {
        return undefined;
      }
      if ((error as { statusCode?: unknown } | undefined)?.statusCode === 504) {
        throw error;
      }
      return await inspect();
    }
  } catch (error: unknown) {
    if (isContainerGoneError(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Read each sharer once what it borrows from has been watched. Only the first is
 * taken from the listing: dealing with the ones before takes long enough for
 * someone to stop or remove one. Resolves undefined for one to leave alone.
 */
function createSharerReader<T extends { Name: string }>(options: {
  dockerApi: SharedNamespaceInspectApi<T>;
  specs: Map<string, T>;
  logContainer: { info: (message: string) => void };
  fail: (message: string) => void;
}): (id: string) => Promise<T | undefined> {
  const { dockerApi, specs, logContainer, fail } = options;
  let first = true;
  return async (id) => {
    const listed = specs.get(id)!;
    if (first) {
      first = false;
      return listed;
    }
    const name = listed.Name.replace(/^\//, '');
    try {
      const current = await inspectListedContainer(dockerApi, id);
      if (!current) {
        logContainer.info(
          `Skipped ${name} because it was removed while Drydock handled other containers`,
        );
      }
      return current;
    } catch (error: unknown) {
      fail(`Unable to check ${name} again, so it was left alone (${getErrorMessage(error)})`);
      return undefined;
    }
  };
}

function getNamespaceReferences(hostConfig: HostConfigLike | undefined): string[] {
  const references: string[] = [];
  for (const mode of NAMESPACE_MODES) {
    const namespace = getNetworkNamespaceReference(hostConfig?.[mode]);
    if (namespace) {
      references.push(namespace);
    }
  }
  return references;
}

/** Every container reference in a host config: the shared namespaces and each volumes_from entry. */
function getBorrowedReferences(hostConfig: HostConfigLike | undefined): string[] {
  const references = getNamespaceReferences(hostConfig);
  if (Array.isArray(hostConfig?.VolumesFrom)) {
    for (const entry of hostConfig.VolumesFrom) {
      references.push(entry.split(':')[0]);
    }
  }
  return references;
}

/** Inspect every listed container that isn't skipped. */
async function inspectListedContainers(
  dockerApi: SharedNamespaceDockerApi,
  skip: (id: string) => boolean,
  unreadable: (name: string, error: unknown, id: string) => void,
  { stallAttempts = 1, parallel = false }: { stallAttempts?: number; parallel?: boolean } = {},
): Promise<Map<string, SharedNamespaceContainerSpec>> {
  const specs = new Map<string, SharedNamespaceContainerSpec>();
  const listed = await retryStalledRead(
    () => dockerApi.listContainers({ all: true }),
    'container listing',
    stallAttempts,
  );
  const candidates = listed.filter(({ Id }) => !skip(Id));
  const inspect = async ({ Id, Names }: ListedContainer) => {
    try {
      return await inspectListedContainer(dockerApi, Id, stallAttempts);
    } catch (error: unknown) {
      unreadable(Names?.[0]?.replace(/^\//, '') ?? Id.slice(0, 12), error, Id);
      return undefined;
    }
  };

  if (parallel) {
    let failed = false;
    const inspected = await mapWithDockerWatchConcurrency(candidates, async (candidate) => {
      // A refusal ends the scan. Drain queued slots without starting more Docker requests.
      if (failed) return undefined;
      try {
        return await inspect(candidate);
      } catch (error: unknown) {
        failed = true;
        throw error;
      }
    });
    // Keep listing order for resolving references and ordering borrowers.
    for (const [index, spec] of inspected.entries()) {
      if (spec) specs.set(candidates[index].Id, spec);
    }
    return specs;
  }
  for (const candidate of candidates) {
    const spec = await inspect(candidate);
    if (spec) specs.set(candidate.Id, spec);
  }
  return specs;
}

/** Which containers each one borrows from, among `owner` and the listed ones. */
function buildBorrowGraph(
  specs: Map<string, SharedNamespaceContainerSpec>,
  owner: { Id: string; Name: string },
  referencesOf: (hostConfig: HostConfigLike | undefined) => string[],
) {
  // The container a reference names: the owner, or another listed container.
  const resolveTarget = (reference: string): { key: string; kind: 'id' | 'name' } | undefined => {
    const ownerMatch = matchesContainer(reference, owner);
    if (ownerMatch) {
      return { key: owner.Id, kind: ownerMatch };
    }
    for (const spec of specs.values()) {
      const kind = matchesContainer(reference, spec);
      if (kind) {
        return { key: spec.Id, kind };
      }
    }
    return undefined;
  };

  const borrowsFrom = new Map<string, Set<string>>();
  for (const spec of specs.values()) {
    const targets = new Set<string>();
    for (const reference of referencesOf(spec.HostConfig)) {
      const target = resolveTarget(reference);
      if (target) {
        targets.add(target.key);
      }
    }
    borrowsFrom.set(spec.Id, targets);
  }
  return { borrowsFrom, resolveTarget };
}

/** Everything that borrows from `ownerId`, directly or through another borrower (fixpoint). */
function collectBorrowers(borrowsFrom: Map<string, Set<string>>, ownerId: string): Set<string> {
  const affected = new Set<string>([ownerId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [id, targets] of borrowsFrom) {
      if (!affected.has(id) && [...targets].some((target) => affected.has(target))) {
        affected.add(id);
        grew = true;
      }
    }
  }
  affected.delete(ownerId);
  return affected;
}

/** Dependency order (Kahn): each after what it borrows. A cycle is left out. */
function sortByDependency(
  affected: Set<string>,
  borrowsFrom: Map<string, Set<string>>,
  ownerId: string,
): string[] {
  const order: string[] = [];
  const done = new Set<string>([ownerId]);
  for (let progressed = true; progressed && order.length < affected.size; ) {
    progressed = false;
    for (const id of affected) {
      if (done.has(id)) {
        continue;
      }
      const waitingOn = [...borrowsFrom.get(id)!].filter((target) => affected.has(target));
      if (waitingOn.every((target) => done.has(target))) {
        done.add(id);
        order.push(id);
        progressed = true;
      }
    }
  }
  return order;
}

/** The containers that borrow from `owner`, and the order to deal with them in. */
function orderBorrowers(
  specs: Map<string, SharedNamespaceContainerSpec>,
  owner: { Id: string; Name: string },
  referencesOf: (hostConfig: HostConfigLike | undefined) => string[],
) {
  const { borrowsFrom, resolveTarget } = buildBorrowGraph(specs, owner, referencesOf);
  const affected = collectBorrowers(borrowsFrom, owner.Id);
  const order = sortByDependency(affected, borrowsFrom, owner.Id);
  return { affected, order, borrowsFrom, resolveTarget };
}

/** Yield ready mutations in order while independent liveness checks run concurrently. */
async function* readyBorrowers(
  order: string[],
  borrowsFrom: Map<string, Set<string>>,
  checks: Map<string, Promise<void>>,
) {
  const remaining = new Set(order);
  while (remaining.size > 0) {
    let next: string | undefined;
    for (const id of remaining) {
      if (
        [...borrowsFrom.get(id)!].every((source) => !remaining.has(source) && !checks.has(source))
      ) {
        next = id;
        break;
      }
    }
    if (next === undefined) {
      await Promise.race(checks.values());
    } else {
      remaining.delete(next);
      yield next;
    }
  }
}

/** The owner's store entry, for the audit log, and what was recorded before it stopped. */
export type SharerFollowUp<Container = unknown> = {
  container?: Container;
  record?: SharerRecord;
  /** The owner was put back by a rollback, not updated. */
  restored?: boolean;
};

/** What shared an owner's namespace or volumes while it was still running. */
export type SharerRecord = {
  ownerStartedAt: string | undefined;
  sharers: Map<string, SharedNamespaceContainerSpec>;
  /** Containers that borrow nothing. A host config never changes, so they aren't read again. */
  unrelated: Set<string>;
};

/**
 * Call just before stopping an owner: stopping it kills everything in its PID
 * namespace, so afterwards there is no telling which sharers were running. Hand
 * the record to the recreate or restart that follows. Never throws; without one
 * the update goes on and a killed sharer is reported by name.
 */
export async function recordSharedNamespaceSharers(
  dockerApi: unknown,
  owner: unknown,
  logContainer: unknown,
): Promise<SharerRecord | undefined> {
  const api = dockerApi as SharedNamespaceDockerApi;
  const { Id, Name, State } = owner as SharedNamespaceContainerSpec;
  if (!api.listContainers || State?.Running !== true) {
    return undefined;
  }
  const log = logContainer as SharedNamespaceLogger;
  const ownerName = String(Name).replace(/^\//, '');
  try {
    const specs = await inspectListedContainers(
      api,
      (id) => id === Id,
      (name, error) => {
        // One silent read is enough: waiting out each of the rest would stall the update.
        if (isDockerReadTimeout(error)) {
          throw error;
        }
        log.warn(
          `Unable to check whether ${name} shares a namespace of ${ownerName} (${getErrorMessage(error)})`,
        );
      },
    );
    const { affected } = orderBorrowers(specs, { Id, Name: ownerName }, getBorrowedReferences);
    return {
      ownerStartedAt: State.StartedAt,
      sharers: new Map([...affected].map((id) => [id, specs.get(id)!])),
      unrelated: new Set(
        [...specs.values()]
          .filter((spec) => getBorrowedReferences(spec.HostConfig).length === 0)
          .map((spec) => spec.Id),
      ),
    };
  } catch (error: unknown) {
    log.warn(
      `Unable to read which containers share a namespace of ${ownerName} (${getErrorMessage(error)}); one that stops with it may stay stopped`,
    );
    return undefined;
  }
}

/** Report confirmed absences without trying to recreate a container someone may have removed. */
function describeRemovedSharers(
  record: SharerRecord | undefined,
  listed: Map<string, SharedNamespaceContainerSpec>,
  unreadable: Set<string>,
  ownerName: string,
): string[] {
  return [...(record?.sharers.values() ?? [])]
    .filter(({ Id }) => !listed.has(Id) && !unreadable.has(Id))
    .map((spec) => {
      const name = spec.Name.replace(/^\//, '');
      return spec.HostConfig?.AutoRemove === true && spec.State?.Running === true
        ? `${name} was removed when ${ownerName} stopped (AutoRemove); recreate it manually`
        : `${name} was present before ${ownerName} stopped but is now missing`;
    });
}

/** A PID sharer that exited 137 may have died with its owner, or may have been stopped by hand. */
function mayHaveDiedWithOwner(spec: SharedNamespaceContainerSpec): boolean {
  return (
    getNetworkNamespaceReference(spec.HostConfig?.PidMode) !== undefined &&
    spec.State?.Running === false &&
    spec.State.ExitCode === 137
  );
}

function getPidReferences(hostConfig: HostConfigLike | undefined): string[] {
  const reference = getNetworkNamespaceReference(hostConfig?.PidMode);
  return reference ? [reference] : [];
}

/**
 * The containers whose stop takes others' PID namespace with it: the owner's PID
 * chain, plus the PID sharers of every other container Drydock stops on the way.
 */
function trackPidSharers(
  specs: Map<string, SharedNamespaceContainerSpec>,
  owner: { Id: string; Name: string },
  dockerApi: SharedNamespaceDockerApi,
  fail: (message: string) => void,
) {
  const { affected: pidSharers } = orderBorrowers(specs, owner, getPidReferences);
  const { borrowsFrom } = buildBorrowGraph(specs, owner, getPidReferences);
  return {
    pidSharers,
    stopping: async (stoppedId: string) => {
      for (const id of collectBorrowers(borrowsFrom, stoppedId)) {
        try {
          const current = await inspectListedContainer(dockerApi, id);
          if (current?.State?.Running === true) {
            pidSharers.add(id);
          }
        } catch (error: unknown) {
          const name = specs.get(id)!.Name.replace(/^\//, '');
          fail(
            `Unable to check whether ${name} was still running before its PID owner stopped (${getErrorMessage(error)})`,
          );
        }
      }
    },
  };
}

/**
 * Stopping a container kills its PID namespace, directly and down a chain. A
 * sharer in it that was running, when recorded or when listed afterwards, and
 * exited 137 died that way; any other stop stands.
 */
function diedWithOwner(
  spec: SharedNamespaceContainerSpec,
  seen: Array<SharedNamespaceContainerSpec | undefined>,
  pidSharers: Set<string>,
): boolean {
  return (
    seen.some((before) => before?.State?.Running === true) &&
    spec.State?.ExitCode === 137 &&
    pidSharers.has(spec.Id)
  );
}

/** What to report about a sharer left stopped: nothing, unless it may have died unrecorded. */
function describeLeftStopped(
  spec: SharedNamespaceContainerSpec,
  name: string,
  recorded: boolean,
): string[] {
  return !recorded && mayHaveDiedWithOwner(spec)
    ? [
        `${name} was already exited (137) and there's no record it was running, so it was left stopped`,
      ]
    : [];
}

/**
 * What every Drydock image sets, whatever it has been renamed to. DD_VERSION
 * alone isn't enough: Datadog has its users set it on their own containers.
 */
function hasDrydockImageEnv(env: string[] | undefined): boolean {
  return (
    env?.includes('WORKDIR=/home/node/app') === true &&
    env.some((entry) => entry.startsWith('DD_VERSION='))
  );
}

/**
 * Whether stopping this sharer could end this process. A container on another's
 * network has that one's hostname, so the self probe finds the owner here: go by
 * what the sharer itself shows. A second Drydock or an agent matches too.
 */
function looksLikeThisDrydock(spec: SharedNamespaceContainerSpec): boolean {
  const runtimeHostname = getRuntimeHostname();
  return (
    isDrydockImageReference(spec.Config?.Image) ||
    hasDrydockImageEnv(spec.Config?.Env) ||
    (/^[a-f0-9]{12,64}$/.test(runtimeHostname) && spec.Id.startsWith(runtimeHostname)) ||
    (spec.Config?.Hostname === runtimeHostname &&
      getNetworkNamespaceReference(spec.HostConfig?.NetworkMode) === undefined)
  );
}

/** A container another one joins that isn't the way that one left it. */
export type NamespaceOwnerOutage = {
  /** Its name, or the reference to it once it is gone. */
  owner: string;
  /** `restarted`: it is up, but started after the container that joins it. */
  state: 'gone' | 'stopped' | 'restarted';
};

const NAMESPACE_OWNER_OUTAGES: Record<NamespaceOwnerOutage['state'], string> = {
  gone: 'no longer exists',
  stopped: "isn't running",
  restarted: 'was restarted after it',
};

export function describeNamespaceOwnerOutage({ owner, state }: NamespaceOwnerOutage): string {
  return `${owner}, which it joins, ${NAMESPACE_OWNER_OUTAGES[state]}`;
}

/**
 * Why a failure of `container` (its inspect) isn't its own: a container whose
 * namespace it joins is gone, can't be joined, or was started after it. A gone
 * or stopped one is reported ahead of a restarted one. An owner that can't be
 * read for another reason is thrown.
 */
export async function findNamespaceOwnerOutage(
  dockerApi: unknown,
  container: unknown,
  previousStart?: number,
): Promise<NamespaceOwnerOutage | undefined> {
  const api = dockerApi as SharedNamespaceInspectApi<SharedNamespaceContainerSpec>;
  const { HostConfig, State } = container as SharedNamespaceContainerSpec;
  const startedAt = Date.parse(String(State?.StartedAt));
  let restarted: NamespaceOwnerOutage | undefined;
  for (const reference of getNamespaceReferences(HostConfig)) {
    let owner: SharedNamespaceContainerSpec;
    try {
      owner = await readWithDeadline(
        api.getContainer(reference).inspect(),
        `Inspect of container ${reference}`,
      );
    } catch (error: unknown) {
      if (isContainerGoneError(error)) {
        return { owner: reference.replace(/^([a-f0-9]{12})[a-f0-9]{52}$/, '$1'), state: 'gone' };
      }
      throw error;
    }
    const name = owner.Name.replace(/^\//, '');
    // Docker refuses to join a container that is between restarts.
    if (owner.State?.Running !== true || owner.State.Restarting === true) {
      return { owner: name, state: 'stopped' };
    }
    if (Date.parse(String(owner.State.StartedAt)) > (previousStart ?? startedAt)) {
      restarted = { owner: name, state: 'restarted' };
    }
  }
  return restarted;
}

export class DrydockPidNamespaceError extends Error {
  /** Without `drydockName`, Docker never answered, so whether one does is unknown. */
  constructor(name: string, drydockName?: string, pidOwner?: string) {
    super(
      drydockName === undefined
        ? `${name} wasn't stopped: Drydock couldn't check whether stopping it would kill Drydock, because Docker didn't answer in time. Try again.`
        : `${name} can't be stopped or replaced by Drydock because ${drydockName} shares ${pidOwner ? `${pidOwner}'s` : 'its'} PID namespace and would be killed. Do it by hand, or remove pid: container:... from Drydock.`,
    );
    this.name = 'DrydockPidNamespaceError';
  }
}

function findDrydockPidSharer(
  specs: Map<string, SharedNamespaceContainerSpec>,
  owner: SharedNamespaceContainerSpec,
  {
    name,
    affected,
    borrowsFrom,
    directPidSharers,
  }: {
    name: string;
    affected: Set<string>;
    borrowsFrom: Map<string, Set<string>>;
    directPidSharers: Set<string>;
  },
): DrydockPidNamespaceError | undefined {
  for (const id of affected) {
    const spec = specs.get(id)!;
    if (spec.State?.Running !== true || !looksLikeThisDrydock(spec)) {
      continue;
    }
    const drydockName = spec.Name.replace(/^\//, '');
    if (directPidSharers.has(id) && owner.State?.Running === true) {
      return new DrydockPidNamespaceError(name, drydockName);
    }
    const pidOwnerId = [...borrowsFrom.get(id)!].find((source) => affected.has(source));
    if (pidOwnerId !== undefined) {
      return new DrydockPidNamespaceError(
        name,
        drydockName,
        specs.get(pidOwnerId)!.Name.replace(/^\//, ''),
      );
    }
  }
  return undefined;
}

/**
 * Why `target` must not be stopped: a running Drydock is in its PID namespace,
 * or in that of a sharer the operation would stop with it, and would die too.
 * Ask before anything changes. A read that fails only warns, so a restricted
 * socket proxy blocks nothing. One that never answers, even when asked again,
 * refuses.
 */
export async function getDrydockPidNamespaceRefusal(
  dockerApi: unknown,
  target: string | SharedNamespaceContainerSpec,
  logContainer: unknown,
  options: {
    /** What the operation stops: by default the owner and everything that borrows from it. */
    stops?: 'owner' | 'namespace-sharers';
    onChecked?: (sharers: SharerRecord) => void;
  } = {},
): Promise<DrydockPidNamespaceError | undefined> {
  const api = dockerApi as SharedNamespaceDockerApi;
  const log = logContainer as SharedNamespaceLogger;
  const name = (typeof target === 'string' ? target : target.Name).replace(/^\//, '');
  if (!api.listContainers) {
    return undefined;
  }
  try {
    const specs = await inspectListedContainers(
      api,
      () => false,
      (unreadableName, error) => {
        if (isDockerReadTimeout(error)) {
          throw error;
        }
        log.warn(
          `Unable to check whether ${unreadableName} is a Drydock sharing the PID namespace of ${name} (${getErrorMessage(error)})`,
        );
      },
      { stallAttempts: 2, parallel: options.stops === 'namespace-sharers' },
    );
    const owner =
      typeof target === 'string'
        ? [...specs.values()].find((spec) => spec.Name.replace(/^\//, '') === name)
        : (specs.get(target.Id) ?? target);
    if (!owner) {
      return undefined;
    }
    specs.delete(owner.Id);
    const { borrowsFrom } = buildBorrowGraph(specs, owner, getPidReferences);
    const directPidSharers = collectBorrowers(borrowsFrom, owner.Id);
    const { affected: namespaceSharers } = orderBorrowers(specs, owner, getNamespaceReferences);
    const affected = {
      owner: directPidSharers,
      'namespace-sharers': namespaceSharers,
      all: orderBorrowers(specs, owner, getBorrowedReferences).affected,
    }[options.stops ?? 'all'];
    const refusal = findDrydockPidSharer(specs, owner, {
      name,
      affected,
      borrowsFrom,
      directPidSharers,
    });
    if (refusal) {
      return refusal;
    }
    options.onChecked?.({
      ownerStartedAt: owner.State?.StartedAt,
      sharers: new Map([...namespaceSharers].map((id) => [id, specs.get(id)!])),
      unrelated: new Set([...specs.keys()].filter((id) => !namespaceSharers.has(id))),
    });
    return undefined;
  } catch (error: unknown) {
    log.warn(
      `Unable to check whether a Drydock shares the PID namespace of ${name} (${getErrorMessage(error)})`,
    );
    return isDockerReadTimeout(error) ? new DrydockPidNamespaceError(name) : undefined;
  }
}

/** Explicit recreation must never restart a borrower outside its selection. */
export async function assertNoSharedNamespaceDependents(
  dockerApi: SharedNamespaceInspectApi<{ Id?: string; HostConfig?: HostConfigLike }> &
    Partial<Pick<SharedNamespaceDockerApi, 'listContainers'>>,
  owner: { Id: string; Name: string },
): Promise<void> {
  if (!dockerApi.listContainers) {
    throw new Error('Unable to check whether another container depends on this one');
  }
  const listed = await readWithDeadline(
    dockerApi.listContainers({ all: true }),
    'container listing',
  );
  for (const { Id } of listed) {
    if (Id === owner.Id) continue;
    const spec = await inspectListedContainer(dockerApi, Id);
    if (!spec) continue;
    if (spec.Id !== Id || !spec.HostConfig) {
      throw new Error('Unable to verify dependency information for another container');
    }
    if (
      getBorrowedReferences(spec.HostConfig).some((reference) => matchesContainer(reference, owner))
    ) {
      throw new Error(
        "Build recreation is unavailable while another container shares this container's network, PID or IPC namespace, or its volumes",
      );
    }
  }
}

/**
 * Rewrite every container reference in a host config through `resolve`, which
 * returns the new id for a reference that points at a replaced container and
 * the kind of match. ID references move to the new id; name references already
 * resolve to the replacement and stay as written. Returns undefined when no
 * reference was touched.
 */
export function buildFollowOwnerHostConfig(
  hostConfig: HostConfigLike | undefined,
  resolve: (reference: string) => { kind: 'id' | 'name'; newId: string } | undefined,
): HostConfigLike | undefined {
  if (!hostConfig) {
    return undefined;
  }
  let borrows = false;
  const rewritten: HostConfigLike = { ...hostConfig };

  for (const mode of NAMESPACE_MODES) {
    const namespace = getNetworkNamespaceReference(hostConfig[mode]);
    const match = namespace ? resolve(namespace) : undefined;
    if (match) {
      borrows = true;
      rewritten[mode] = `${NETWORK_NAMESPACE_PREFIX}${match.newId}`;
    }
  }

  if (Array.isArray(hostConfig.VolumesFrom)) {
    rewritten.VolumesFrom = hostConfig.VolumesFrom.map((entry) => {
      const [reference, ...modes] = entry.split(':');
      const match = resolve(reference);
      if (!match) {
        return entry;
      }
      borrows = true;
      return match.kind === 'id' ? [match.newId, ...modes].join(':') : entry;
    });
  }

  return borrows ? rewritten : undefined;
}

/**
 * Watch a sharer that was just started, as an updated container is watched. A
 * grace of 0 still looks once, so one that exited at once is named. Never throws.
 */
async function watchSharer(options: {
  inspect: () => Promise<SharedNamespaceContainerSpec>;
  containerName: string;
  graceMs: number;
  logger: SharedNamespaceLogger;
  down: () => void;
  unchecked: (reason: string) => void;
}): Promise<void> {
  const { inspect, containerName, graceMs, logger } = options;
  try {
    await verifyContainerStillRunning({
      container: { inspect },
      containerName,
      graceMs: Math.max(graceMs, 1),
      logger,
      requireInspection: true,
    });
  } catch (error: unknown) {
    if (error instanceof PostStartUninspectableError) {
      options.unchecked(error.message);
    } else {
      options.down();
    }
  }
}

/** Why a borrower can't be recreated, if it can't. */
function describeRecreateBlocker(
  spec: SharedNamespaceContainerSpec,
  name: string,
  sources: { failed: boolean; down: boolean },
): string | undefined {
  if (looksLikeThisDrydock(spec)) {
    return `${name} looks like this Drydock, so it was not recreated; recreate it manually`;
  }
  if (sources.failed) {
    return `Skipped ${name} because a container it shares a namespace or volumes with could not be recreated`;
  }
  return sources.down
    ? `Skipped ${name} because a container it shares a namespace with isn't running`
    : undefined;
}

/**
 * After an owner container was replaced (same name, new ID), recreate every
 * container that borrows its namespace or volumes, directly or through another
 * borrower, so it follows the new owner. The affected set is computed up front
 * and recreated in dependency order. Every reference a borrower holds (its
 * namespaces and each volumes_from entry) is rewritten through one old-to-new id
 * map before it is created, so a borrower of several recreated containers never
 * gets a stale id. A borrower whose own dependency failed is skipped. One that
 * was running before the owner stopped is started again, watched through the
 * post-start grace, and reported if it doesn't stay up. Failures are returned
 * and logged, never thrown: the owner's update already succeeded.
 */
export async function recreateSharedNamespaceDependents(options: {
  dockerApi: SharedNamespaceDockerApi;
  previousContainerId: string;
  containerName: string;
  logContainer: SharedNamespaceLogger;
  recreateDependent: RecreateDependent;
  record?: SharerRecord;
  /** Told the new id of each borrower recreated, for later lookups by the old one. */
  onReplaced?: (oldId: string, newId: string) => void;
  graceMs?: number;
}): Promise<SharedNamespaceRecreateResult> {
  const { dockerApi, previousContainerId, containerName, logContainer, recreateDependent } =
    options;
  const { record, onReplaced, graceMs = 0 } = options;
  const failures: string[] = [];
  const unchecked: string[] = [];
  const report = (messages: string[], message: string) => {
    messages.push(message);
    logContainer.warn(message);
  };
  const fail = (message: string) => report(failures, message);

  const unreadable = new Set<string>();
  let ownerNewId: string;
  let specs: Map<string, SharedNamespaceContainerSpec>;
  let diagnosticApi: SharedNamespaceDockerApi | undefined = dockerApi;
  try {
    const owner = await dockerApi.getContainer(containerName);
    ownerNewId = (await readWithDeadline(owner.inspect(), 'inspect')).Id;
    // If the listing itself fails, use the pre-stop record instead of listing again.
    diagnosticApi = undefined;
    specs = await inspectListedContainers(
      dockerApi,
      (id) => id === previousContainerId || id === ownerNewId || record?.unrelated.has(id) === true,
      (name, error, id) => {
        unreadable.add(id);
        report(
          unchecked,
          `Unable to check whether ${name} shares the namespace or volumes of ${containerName} (${getErrorMessage(error)})`,
        );
      },
    );
  } catch (error: unknown) {
    const sharers = await describeNetworkSharers(
      diagnosticApi,
      { Id: previousContainerId, Name: containerName },
      record,
    );
    report(
      unchecked,
      `Unable to look for containers sharing the namespace of ${containerName} (${getErrorMessage(error)})${sharers}`,
    );
    return { failures, unchecked };
  }

  describeRemovedSharers(record, specs, unreadable, containerName).forEach(fail);
  const previousOwner = { Id: previousContainerId, Name: containerName };
  const { affected, order, borrowsFrom, resolveTarget } = orderBorrowers(
    specs,
    previousOwner,
    getBorrowedReferences,
  );
  const { pidSharers, stopping } = trackPidSharers(specs, previousOwner, dockerApi, fail);

  const newIds = new Map<string, string>([[previousContainerId, ownerNewId]]);
  const failedIds = new Set<string>();
  const downIds = new Set<string>();
  const checks = new Map<string, Promise<void>>();
  const readSharer = createSharerReader({ dockerApi, specs, logContainer, fail });
  for await (const id of readyBorrowers(order, borrowsFrom, checks)) {
    const dependentName = specs.get(id)!.Name.replace(/^\//, '');
    const sources = [...borrowsFrom.get(id)!];
    // What it borrows from is watched first; the rest are watched side by side.
    const dependentSpec = await readSharer(id);
    if (!dependentSpec) {
      failedIds.add(id);
      continue;
    }
    const isRunning = dependentSpec.State?.Running === true;
    const killed =
      !isRunning &&
      diedWithOwner(dependentSpec, [record?.sharers.get(id), specs.get(id)], pidSharers);
    const starts = isRunning || killed;
    const blocker = describeRecreateBlocker(dependentSpec, dependentName, {
      failed: sources.some((source) => failedIds.has(source)),
      down:
        starts &&
        getNamespaceReferences(dependentSpec.HostConfig).some((reference) =>
          downIds.has(resolveTarget(reference)?.key as string),
        ),
    });
    if (blocker) {
      failedIds.add(id);
      fail(blocker);
      continue;
    }
    // Every affected container borrows from the owner or from a container recreated
    // before it, so at least one reference always resolves.
    const hostConfig = buildFollowOwnerHostConfig(dependentSpec.HostConfig, (reference) => {
      const target = resolveTarget(reference);
      const newId = target && newIds.get(target.key);
      return target && newId ? { kind: target.kind, newId } : undefined;
    })!;
    logContainer.info(
      `Recreate ${dependentName} so it follows the replaced container ${containerName}`,
    );
    if (starts) {
      await stopping(id);
    }
    let replacement: { id: string };
    try {
      replacement = await recreateDependent(
        killed ? { ...dependentSpec, startAfterRecreate: true } : dependentSpec,
        hostConfig,
      );
    } catch (error: unknown) {
      failedIds.add(id);
      fail(`Unable to recreate ${dependentName} (${getErrorMessage(error)})`);
      continue;
    }
    newIds.set(id, replacement.id);
    onReplaced?.(id, replacement.id);
    if (starts) {
      checks.set(
        id,
        watchSharer({
          inspect: async () => (await dockerApi.getContainer(replacement.id)).inspect(),
          containerName: dependentName,
          graceMs,
          logger: logContainer,
          down: () => {
            downIds.add(id);
            fail(`${dependentName} was running before but is not running after being recreated`);
          },
          unchecked: (reason) =>
            fail(
              `${dependentName} was recreated, but whether it is running couldn't be checked (${reason})`,
            ),
        }).finally(() => checks.delete(id)),
      );
    } else {
      // Nothing that borrows its namespace can start against it.
      downIds.add(id);
      describeLeftStopped(dependentSpec, dependentName, record?.sharers.has(id) === true).forEach(
        fail,
      );
    }
  }
  await Promise.all(checks.values());
  if (order.length < affected.size) {
    fail('Skipped containers with circular namespace or volume references');
  }
  return { failures, unchecked };
}

type RestartableContainer = {
  inspect: () => Promise<SharedNamespaceContainerSpec>;
  restart: (...options: [] | [{ t: number }]) => Promise<unknown>;
};

function getStartTime(spec: SharedNamespaceContainerSpec): number {
  return Date.parse(String(spec.State?.StartedAt));
}

/**
 * Whether a sharer that was up is still dead, or in the namespaces what it
 * borrows from had before. Without a record only one running since before that
 * started is known to be.
 */
function isLeftBehind(
  spec: SharedNamespaceContainerSpec,
  sourceStart: number,
  recorded: boolean,
): boolean {
  const startedAt = getStartTime(spec);
  if (spec.State?.Running === true && spec.State.Restarting !== true && startedAt >= sourceStart) {
    return false;
  }
  return recorded || startedAt < sourceStart;
}

/** Restart a sharer that needs it. Returns why it wasn't restarted, if it wasn't. */
async function restartSharer(options: {
  getContainer: () => Promise<RestartableContainer>;
  spec: SharedNamespaceContainerSpec;
  name: string;
  dependencyDown: boolean;
  announce: () => Promise<void>;
}): Promise<string | undefined> {
  const { getContainer, spec, name, dependencyDown, announce } = options;
  if (looksLikeThisDrydock(spec)) {
    return `${name} looks like this Drydock, so it was not restarted; restart it manually`;
  }
  if (dependencyDown) {
    return `Skipped ${name} because a container it shares a namespace with isn't running`;
  }
  await announce();
  try {
    await (await getContainer()).restart(...containerStopArgs(spec));
    return undefined;
  } catch (error: unknown) {
    return `Unable to restart ${name} (${getErrorMessage(error)})`;
  }
}

/** When the owner started and what to look through, or nothing if there's nothing to do. */
async function readAfterRestart(options: {
  dockerApi: SharedNamespaceDockerApi;
  ownerId: string;
  containerName: string;
  record: SharerRecord | undefined;
  fail: (message: string) => void;
}) {
  const { dockerApi, ownerId, containerName, record, fail } = options;
  if (!dockerApi.listContainers) {
    return undefined;
  }
  let diagnosticApi: SharedNamespaceDockerApi | undefined = dockerApi;
  try {
    const owner = (await dockerApi.getContainer(ownerId)) as unknown as RestartableContainer;
    const startedAt = (await readWithDeadline(owner.inspect(), 'inspect')).State?.StartedAt;
    // The same start time means it was never stopped, so nothing lost its namespace.
    if (record && startedAt && startedAt === record.ownerStartedAt) {
      return undefined;
    }
    diagnosticApi = undefined;
    const unreadable = new Set<string>();
    const specs = await inspectListedContainers(
      dockerApi,
      (id) => id === ownerId || record?.unrelated.has(id) === true,
      (name, error, id) => {
        unreadable.add(id);
        fail(
          `Unable to check whether ${name} shares a namespace of ${containerName} (${getErrorMessage(error)})`,
        );
      },
    );
    return { ownerStart: Date.parse(String(startedAt)), specs, unreadable };
  } catch (error: unknown) {
    const sharers = await describeNetworkSharers(
      diagnosticApi,
      { Id: ownerId, Name: containerName },
      record,
    );
    fail(
      `Unable to look for containers to restart after ${containerName} (${getErrorMessage(error)})${sharers}`,
    );
    return undefined;
  }
}

function trackRestartedSharer(
  id: string,
  name: string,
  {
    checks,
    down,
    fail,
    getContainer,
    graceMs,
    logContainer,
    starts,
  }: {
    checks: Map<string, Promise<void>>;
    down: Set<string>;
    fail: (message: string) => void;
    getContainer: (id: string) => Promise<RestartableContainer>;
    graceMs: number;
    logContainer: SharedNamespaceLogger;
    starts: Map<string, number>;
  },
): void {
  // Until it is read again, whatever borrows from it counts as behind.
  starts.set(id, Number.POSITIVE_INFINITY);
  checks.set(
    id,
    watchSharer({
      inspect: async () => {
        const restarted = await (await getContainer(id)).inspect();
        starts.set(id, getStartTime(restarted));
        return restarted;
      },
      containerName: name,
      graceMs,
      logger: logContainer,
      down: () => {
        down.add(id);
        fail(`Unable to restart ${name} (it is not running after the restart)`);
      },
      unchecked: (reason) =>
        fail(`Restarted ${name}, but whether it is running couldn't be checked (${reason})`),
    }).finally(() => checks.delete(id)),
  );
}

/**
 * After an owner was stopped and the same container started again (a rolled
 * back update), its namespaces are new ones and every sharer is left dead or in
 * the old ones. Restart those still running and those that died with it, each
 * after what it borrows; one stopped since for another reason stays stopped.
 * volumes_from needs nothing. Without a record only a sharer still running from
 * before what it borrows from started is known to need it. Failures are
 * returned and logged, never thrown.
 */
export async function restartSharedNamespaceSharers(options: {
  dockerApi: unknown;
  ownerId: string;
  containerName: string;
  logContainer: SharedNamespaceLogger;
  record?: SharerRecord;
  graceMs?: number;
  onlyRecordedRunning?: boolean;
}): Promise<string[]> {
  const { ownerId, containerName, logContainer, record } = options;
  const dockerApi = options.dockerApi as SharedNamespaceDockerApi;
  const failures: string[] = [];
  const fail = (message: string) => {
    failures.push(message);
    logContainer.warn(message);
  };
  const after = await readAfterRestart({ dockerApi, ownerId, containerName, record, fail });
  if (!after) {
    return failures;
  }
  const { ownerStart, specs, unreadable } = after;

  describeRemovedSharers(record, specs, unreadable, containerName).forEach(fail);
  await restartBorrowers(options, { dockerApi, ownerStart, specs, fail });
  return failures;
}

async function restartBorrowers(
  options: Parameters<typeof restartSharedNamespaceSharers>[0],
  {
    dockerApi,
    ownerStart,
    specs,
    fail,
  }: {
    dockerApi: SharedNamespaceDockerApi;
    ownerStart: number;
    specs: Map<string, SharedNamespaceContainerSpec>;
    fail: (message: string) => void;
  },
): Promise<void> {
  const { ownerId, containerName, logContainer, record, graceMs = 0 } = options;
  const getContainer = async (id: string) =>
    (await dockerApi.getContainer(id)) as unknown as RestartableContainer;
  const restoredOwner = { Id: ownerId, Name: containerName };
  const { order, borrowsFrom } = orderBorrowers(specs, restoredOwner, getNamespaceReferences);
  const { pidSharers, stopping } = trackPidSharers(specs, restoredOwner, dockerApi, fail);
  const starts = new Map([...specs.values()].map((spec) => [spec.Id, getStartTime(spec)]));
  starts.set(ownerId, ownerStart);
  const down = new Set<string>();
  const checks = new Map<string, Promise<void>>();
  const readSharer = createSharerReader({ dockerApi, specs, logContainer, fail });
  for await (const id of readyBorrowers(order, borrowsFrom, checks)) {
    const name = specs.get(id)!.Name.replace(/^\//, '');
    const sources = [...borrowsFrom.get(id)!];
    const spec = await readSharer(id);
    if (!spec) {
      down.add(id);
      continue;
    }
    starts.set(id, getStartTime(spec));
    const before = record?.sharers.get(id);
    if (options.onlyRecordedRunning && before?.State?.Running !== true) {
      continue;
    }
    if (spec.State?.Running !== true && !diedWithOwner(spec, [before, specs.get(id)], pidSharers)) {
      down.add(id);
      describeLeftStopped(spec, name, before !== undefined).forEach(fail);
      continue;
    }
    const sourceStart = Math.max(ownerStart, ...sources.map((source) => starts.get(source)!));
    if (!isLeftBehind(spec, sourceStart, record !== undefined)) {
      continue;
    }
    const problem = await restartSharer({
      getContainer: () => getContainer(id),
      spec,
      name,
      dependencyDown: sources.some((source) => down.has(source)),
      // Called only when it is about to be restarted.
      announce: async () => {
        await stopping(id);
        logContainer.info(`Restart ${name} so it rejoins the namespace of ${containerName}`);
      },
    });
    if (problem) {
      down.add(id);
      fail(problem);
      continue;
    }
    trackRestartedSharer(id, name, {
      checks,
      down,
      fail,
      getContainer,
      graceMs,
      logContainer,
      starts,
    });
  }
  await Promise.all(checks.values());
}
