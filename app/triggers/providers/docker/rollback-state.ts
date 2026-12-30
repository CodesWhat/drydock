import log from '../../../log/index.js';
import * as storeContainer from '../../../store/container.js';

const rollbackStateLog = log.child({ component: 'rollback-state' });

export interface RollbackCandidateSource {
  image?: {
    tag?: { value?: string };
    digest?: { watch?: boolean; value?: string; repoDigests?: string[] };
  };
  result?: { digest?: string; indexDigest?: string; tag?: string };
}

export interface StoredContainerReference {
  id?: string;
  name: string;
  watcher: string;
  agent?: string;
}

/** The version a rollback undid, in the form the eligibility gate compares. */
interface RollbackTarget {
  /** Its digest, or its tag when no digest was known. */
  targetDigest: string;
  /** Its tag, for a later check that resolves no digest. */
  targetTag?: string;
}

interface RecordUpdateRollbackOptions extends RollbackTarget {
  reason: string;
  lastError?: string;
}

/**
 * The candidate identity the "last update rolled back" gate compares against:
 * digest when the registry result has one, otherwise the tag. A tag update
 * keeps its tag as well: without digest watch a candidate's digest is only
 * looked up while the fast lane or the relative gate needs it, so a later check
 * may have none.
 *
 * `pulledImage` is the pinned reference the update ran, when there is one. A tag
 * can move between discovery and the pull, so a digest the candidate doesn't
 * report replaces the discovered one. Its list digest keeps the discovered one,
 * which the gate matches either way.
 */
export function getRollbackCandidateTarget(
  container: RollbackCandidateSource,
  fallback: string | undefined,
  pulledImage?: string,
): RollbackTarget {
  const tag = container.result?.tag;
  const pulled = pulledImage?.split('@')[1];
  const digest =
    pulled && pulled !== container.result?.indexDigest ? pulled : container.result?.digest;
  if (digest && tag !== undefined && tag !== container.image?.tag?.value) {
    return { targetDigest: digest, targetTag: tag };
  }
  return { targetDigest: digest ?? tag ?? fallback ?? '' };
}

/**
 * The same identity for the running version, which a manual rollback undoes.
 * `result` can't name it: it holds whatever is pending, maybe something newer.
 * Without digest watch the digest is the local RepoDigest, which is the list or
 * manifest digest a candidate reports. Only digest watch picks the current one
 * of several, so without it an image with several goes by its tag.
 */
export function getRunningVersionTarget(container: RollbackCandidateSource): RollbackTarget {
  const tag = container.image?.tag?.value;
  const { watch, value, repoDigests } = container.image?.digest ?? {};
  const digest = watch || new Set(repoDigests).size < 2 ? value : undefined;
  if (digest === undefined) {
    return { targetDigest: tag ?? '' };
  }
  return { targetDigest: digest, ...(tag === undefined ? {} : { targetTag: tag }) };
}

function findStoredContainer(container: StoredContainerReference) {
  const byId = container.id ? storeContainer.getContainer(container.id) : undefined;
  if (byId) {
    return byId;
  }
  // The update recreated the container, so the id the update ran against may
  // no longer be the one the store holds. Name and watcher are stable.
  return storeContainer
    .getContainers({ name: container.name, watcher: container.watcher })
    .find((candidate) => (candidate.agent ?? undefined) === (container.agent ?? undefined));
}

/**
 * Forget the rollback record after a good update: on every stored row of this
 * container, since the watcher may already have stored the replacement, and on
 * the copy the store holds for one. A store failure is logged, never thrown.
 */
export function clearUpdateRollback(container: StoredContainerReference): void {
  try {
    storeContainer.discardUpdateRollback(container);
    for (const stored of storeContainer.getContainers({
      name: container.name,
      watcher: container.watcher,
    })) {
      if ((stored.agent ?? undefined) === (container.agent ?? undefined) && stored.updateRollback) {
        storeContainer.updateContainer({ ...stored, updateRollback: undefined });
      }
    }
  } catch (error: unknown) {
    rollbackStateLog.warn(
      `Cannot clear rollback state for ${container.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Persist `updateRollback` for a rollback that ran after the update had
 * already succeeded (health or liveness failure, or the manual rollback API).
 * Without it the "last update rolled back" gate has no input and the same bad
 * candidate is re-applied once the recently-applied suppression lapses.
 * `container.id` is the container the rollback removed. A store failure is
 * logged, never thrown: the rollback itself already worked.
 */
export function recordUpdateRollback(
  container: StoredContainerReference,
  options: RecordUpdateRollbackOptions,
): void {
  try {
    const updateRollback = {
      recordedAt: new Date().toISOString(),
      targetDigest: options.targetDigest,
      ...(options.targetTag === undefined ? {} : { targetTag: options.targetTag }),
      reason: options.reason,
      lastError: options.lastError ?? '',
    };
    const stored = findStoredContainer(container);
    // The rollback recreated the container. Unless the watcher already stored the
    // replacement, hold the record for it.
    if (!stored || stored.id === container.id) {
      storeContainer.retainUpdateRollback(container, updateRollback);
    }
    if (stored) {
      storeContainer.updateContainer({ ...stored, updateRollback });
    }
  } catch (error: unknown) {
    rollbackStateLog.warn(
      `Cannot record rollback state for ${container.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
