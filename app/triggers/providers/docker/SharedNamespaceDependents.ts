import {
  getNetworkNamespaceReference,
  NETWORK_NAMESPACE_PREFIX,
} from '../../../docker/network-namespace.js';
import { getErrorMessage } from '../../../util/error.js';
import { readWithDeadline } from './docker-read-deadline.js';

/**
 * Containers that borrow another container's namespace or volumes
 * (`network_mode: container:<id>` / `service:<name>`, or `volumes_from`) hold
 * a reference to the owner's container ID. Recreating the owner mints a new
 * ID, so the borrower keeps pointing at the removed container: it loses its
 * network (the namespace died with the owner and a plain restart fails with
 * "joining network namespace of container: No such container") or keeps the
 * old container's volume mounts. The borrower has to be recreated with the
 * reference rewritten to the new owner.
 */

type SharedNamespaceLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

type HostConfigLike = {
  NetworkMode?: string;
  VolumesFrom?: string[] | null;
  [key: string]: unknown;
};

export type SharedNamespaceContainerSpec = {
  Id: string;
  Name: string;
  HostConfig?: HostConfigLike;
  [key: string]: unknown;
};

type SharedNamespaceInspectApi<T> = {
  getContainer: (identifier: string) => {
    inspect: () => Promise<T>;
  };
};

type SharedNamespaceDockerApi = SharedNamespaceInspectApi<SharedNamespaceContainerSpec> & {
  listContainers: (options: { all: boolean }) => Promise<Array<{ Id: string; Names?: string[] }>>;
};

type RecreateDependent = (
  dependentSpec: SharedNamespaceContainerSpec,
  hostConfig: HostConfigLike,
) => Promise<void>;

export type SharedNamespaceRecreateResult = {
  /** One message per borrower that could not be recreated or was skipped. */
  failures: string[];
  /** One message per container that could not be read, so it may or may not be a borrower. */
  unchecked: string[];
};

const MIN_ABBREVIATED_ID_LENGTH = 12;

function matchesContainer(
  reference: string,
  spec: { Id: string; Name: string },
): 'id' | 'name' | undefined {
  if (
    reference === spec.Id ||
    (reference.length >= MIN_ABBREVIATED_ID_LENGTH && spec.Id.startsWith(reference))
  ) {
    return 'id';
  }
  return reference === spec.Name.replace(/^\//, '') ? 'name' : undefined;
}

function isContainerGoneError(error: unknown): boolean {
  return (error as { statusCode?: unknown } | undefined)?.statusCode === 404;
}

/**
 * Inspect a listed container, retrying once. Returns undefined when it was
 * removed since the list, so it cannot be a borrower any more. Any other error
 * leaves that unknown and is thrown.
 */
async function inspectListedContainer<T>(
  dockerApi: SharedNamespaceInspectApi<T>,
  id: string,
): Promise<T | undefined> {
  const inspect = async () =>
    readWithDeadline((await dockerApi.getContainer(id)).inspect(), 'inspect');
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

/** Every container reference in a host config: the shared namespace and each volumes_from entry. */
function getBorrowedReferences(hostConfig: HostConfigLike | undefined): string[] {
  const references: string[] = [];
  const namespace = getNetworkNamespaceReference(hostConfig?.NetworkMode);
  if (namespace) {
    references.push(namespace);
  }
  if (Array.isArray(hostConfig?.VolumesFrom)) {
    for (const entry of hostConfig.VolumesFrom) {
      references.push(entry.split(':')[0]);
    }
  }
  return references;
}

/**
 * Every reference that breaks when its owner is replaced. A shared PID or IPC
 * namespace dies with the owner too, though the cascade after an ordinary update
 * only follows the network and volumes.
 */
function getOwnerDependentReferences(hostConfig: HostConfigLike): string[] {
  const namespaces = [hostConfig.PidMode, hostConfig.IpcMode]
    .map(getNetworkNamespaceReference)
    .filter((reference): reference is string => reference !== undefined);
  return [...getBorrowedReferences(hostConfig), ...namespaces];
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
      getOwnerDependentReferences(spec.HostConfig).some((reference) =>
        matchesContainer(reference, owner),
      )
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

  const namespace = getNetworkNamespaceReference(hostConfig.NetworkMode);
  if (namespace) {
    const match = resolve(namespace);
    if (match) {
      borrows = true;
      rewritten.NetworkMode = `${NETWORK_NAMESPACE_PREFIX}${match.newId}`;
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
 * After an owner container was replaced (same name, new ID), recreate every
 * container that borrows its namespace or volumes, directly or through another
 * borrower, so it follows the new owner. The affected set is computed up front
 * and recreated in dependency order. Every reference a borrower holds (its
 * network and each volumes_from entry) is rewritten through one old-to-new id
 * map before it is created, so a borrower of several recreated containers never
 * gets a stale id. A borrower whose own dependency failed is skipped. Failures
 * are returned and logged, never thrown: the owner's update already succeeded.
 */
export async function recreateSharedNamespaceDependents(options: {
  dockerApi: SharedNamespaceDockerApi;
  previousContainerId: string;
  containerName: string;
  logContainer: SharedNamespaceLogger;
  recreateDependent: RecreateDependent;
}): Promise<SharedNamespaceRecreateResult> {
  const { dockerApi, previousContainerId, containerName, logContainer, recreateDependent } =
    options;
  const failures: string[] = [];
  const unchecked: string[] = [];
  const report = (messages: string[], message: string) => {
    messages.push(message);
    logContainer.warn(message);
  };
  const fail = (message: string) => report(failures, message);

  let ownerNewId: string;
  const specs = new Map<string, SharedNamespaceContainerSpec>();
  try {
    const owner = await dockerApi.getContainer(containerName);
    ownerNewId = (await readWithDeadline(owner.inspect(), 'inspect')).Id;
    const listed = await readWithDeadline(
      dockerApi.listContainers({ all: true }),
      'container listing',
    );
    for (const { Id, Names } of listed) {
      if (Id === previousContainerId || Id === ownerNewId) {
        continue;
      }
      try {
        const spec = await inspectListedContainer(dockerApi, Id);
        if (spec) {
          specs.set(Id, spec);
        }
      } catch (error: unknown) {
        const name = Names?.[0]?.replace(/^\//, '') ?? Id.slice(0, 12);
        report(
          unchecked,
          `Unable to check whether ${name} shares the namespace or volumes of ${containerName} (${getErrorMessage(error)})`,
        );
      }
    }
  } catch (error: unknown) {
    report(
      unchecked,
      `Unable to look for containers sharing the namespace of ${containerName} (${getErrorMessage(error)})`,
    );
    return { failures, unchecked };
  }

  // The container a reference names: the replaced owner, or another listed container.
  const resolveTarget = (reference: string): { key: string; kind: 'id' | 'name' } | undefined => {
    const ownerMatch = matchesContainer(reference, {
      Id: previousContainerId,
      Name: containerName,
    });
    if (ownerMatch) {
      return { key: previousContainerId, kind: ownerMatch };
    }
    for (const spec of specs.values()) {
      const kind = matchesContainer(reference, spec);
      if (kind) {
        return { key: spec.Id, kind };
      }
    }
    return undefined;
  };

  // Which containers borrow from which, then the affected set (fixpoint) in
  // dependency order (Kahn): a borrower is only recreated after what it borrows.
  const borrowsFrom = new Map<string, Set<string>>();
  for (const spec of specs.values()) {
    const targets = new Set<string>();
    for (const reference of getBorrowedReferences(spec.HostConfig)) {
      const target = resolveTarget(reference);
      if (target) {
        targets.add(target.key);
      }
    }
    borrowsFrom.set(spec.Id, targets);
  }
  const affected = new Set<string>([previousContainerId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [id, targets] of borrowsFrom) {
      if (!affected.has(id) && [...targets].some((target) => affected.has(target))) {
        affected.add(id);
        grew = true;
      }
    }
  }
  affected.delete(previousContainerId);

  const order: string[] = [];
  const done = new Set<string>([previousContainerId]);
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

  const newIds = new Map<string, string>([[previousContainerId, ownerNewId]]);
  const failedIds = new Set<string>();
  for (const id of order) {
    const dependentSpec = specs.get(id)!;
    const dependentName = dependentSpec.Name.replace(/^\//, '');
    const dependencyFailed = [...borrowsFrom.get(id)!].find((target) => failedIds.has(target));
    if (dependencyFailed) {
      failedIds.add(id);
      fail(
        `Skipped ${dependentName} because a container it shares a namespace or volumes with could not be recreated`,
      );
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
    try {
      await recreateDependent(dependentSpec, hostConfig);
      const recreated = await dockerApi.getContainer(dependentName);
      newIds.set(id, (await readWithDeadline(recreated.inspect(), 'inspect')).Id);
    } catch (error: unknown) {
      failedIds.add(id);
      fail(`Unable to recreate ${dependentName} (${getErrorMessage(error)})`);
    }
  }
  if (order.length < affected.size) {
    fail('Skipped containers with circular namespace or volume references');
  }
  return { failures, unchecked };
}
