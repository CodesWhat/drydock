/**
 * Container store.
 */
import { createHash } from 'node:crypto';
import { byString, byValues } from 'sort-es';
import {
  isSensitiveEnvEntry,
  REDACTED_ENV_VALUE,
  redactContainerRuntimeEnv,
  redactContainersRuntimeEnv,
  redactRuntimeDetailsForStorage,
} from '../api/container/shared.js';
import { getDefaultCacheMaxEntries } from '../configuration/runtime-defaults.js';
import type {
  ContainerLifecycleEventContext,
  ContainerLifecycleEventPayload,
} from '../event/index.js';
import * as container from '../model/container.js';
import { toPositiveInteger } from '../util/parse.js';
import { stripUrlCredentials } from '../util/url-credentials.js';

const { validate: validateContainer } = container;

import {
  emitContainerAdded,
  emitContainerHealthStatusChange,
  emitContainerHealthTransition,
  emitContainerRemoved,
  emitContainerUpdated,
} from '../event/index.js';
import {
  deriveContainerIdentityKey,
  deriveContainerIdRetentionKey,
  getCandidateIdentityFields,
  getCanonicalContainerName,
  getComposeProjectService,
  hasCandidateIdentityChanged,
  hasRawUpdate,
  isRollbackContainerName,
} from '../model/container.js';
import { getContainerGroup } from '../model/container-group.js';
import { toContainerGroupPolicySnapshot } from '../model/group-policy.js';
import {
  applyLabelOwnedState,
  buildLabelOwnedState,
  captureDeclaredFromFlat,
  inferDeclaredSources,
  LABEL_OWNED_FIELDS,
  type LabelOwnedDeclared,
  type LabelOwnedState,
  parseLabelOwnedState,
  pickLabelOwnedFlat,
} from '../model/label-owned.js';
import { getMaturityLabelAges, isMaturityGatePending } from '../model/maturity-policy.js';
import {
  applyDeclarativeUpdatePolicy,
  applyGroupUpdatePolicyLayer,
  applyUpdatePolicyOverrides,
  getUpdatePolicyOverrides,
} from '../model/update-policy.js';
import { stampCandidateFirstSeen } from '../tag/update-candidates.js';
import { getErrorMessage } from '../util/error.js';
import { ddActionAuto } from '../watchers/providers/docker/label.js';
import { resolveTriggerLabelValuesPure } from '../watchers/providers/docker/trigger-label-resolution.js';
import type { Database, Row } from './db/driver.js';
import * as groupPolicyStore from './group-policy.js';
import * as labelOverrideStore from './label-override.js';
import * as updateLifecycleCacheStore from './update-lifecycle-cache.js';
import * as updatePolicyRetentionCacheStore from './update-policy-retention-cache.js';

let db: Database | undefined;
const containersQueryCache = new Map<string, container.Container[]>();
const containersQueryCacheReverseIndex = new Map<string, Map<string, Set<string>>>();
const containersQueryCacheAlwaysInvalidateKeys = new Set<string>();
const containersQueryCacheMalformedKeys = new Set<string>();
const containersQueryCacheParsedEntries = new Map<string, Array<readonly [string, unknown]>>();
const DEFAULT_CACHE_MAX_ENTRIES = getDefaultCacheMaxEntries();

// Security state cache: keyed by "{watcher}::{name}" to survive container recreation
const DEFAULT_CONTAINERS_QUERY_CACHE_MAX_ENTRIES = DEFAULT_CACHE_MAX_ENTRIES;
const DEFAULT_SECURITY_STATE_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_UPDATE_LIFECYCLE_CACHE_TTL_MS = 30 * 60 * 1000;
// Deliberately far longer than the lifecycle cache's 30 min: a maturity soak encodes
// days-long user intent, and a replacement container can lag its predecessor by a long
// image pull. A short TTL here would only narrow the #496 repro window, not close it.
const DEFAULT_UPDATE_POLICY_RETENTION_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SECURITY_STATE_CACHE_MAX_ENTRIES = DEFAULT_CACHE_MAX_ENTRIES;
const SECURITY_STATE_CACHE_PRUNE_SCAN_BUDGET = 10;
const UNSAFE_QUERY_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTAINER_QUERY_CONTROL_KEYS = new Set(['excludeRollbackContainers']);
const STABLE_UNDEFINED_SENTINEL = '__undefined__';
const toContainerFreshStateKey = container.getContainerIdentityKey;

type SecurityStateCacheEntry = {
  security: unknown;
  expiresAt: number;
};

const securityStateCache = new Map<string, SecurityStateCacheEntry>();
const pendingFreshStateAfterManualUpdate = new Map<string, number>();
const containerSecurityStateHashCache = new Map<string, string>();
let securityStateObjectHashCache = new WeakMap<object, string>();
let securityStateCachePruneIterator:
  | IterableIterator<[string, SecurityStateCacheEntry]>
  | undefined;

type UpdateLifecycleCacheEntry = {
  updateDetectedAt: string;
  firstSeenAt?: string;
  maturityGatePendingSince?: string;
  resultSignature: string;
  expiresAt: number;
};

const updateLifecycleCache = new Map<string, UpdateLifecycleCacheEntry>();

// #496: updatePolicy is durable, user-set configuration (maturity gate, skips, snooze) that
// lives on the container document, which is keyed by Docker's ephemeral container id. A
// recreate mints a new id, so ingestion takes insertContainer (which cannot merge from a
// predecessor) rather than updateContainer (which can). Without this cache the policy is
// dropped, and isUpdateSuppressed() reads an absent policy as "no gating" rather than
// "default gating", so the very next update fires with no soak at all.
//
// Unlike the security-state cache this is deliberately NOT gated behind isLocalContainer:
// the #386 exclusion exists because runtime state is meaningless across agents, whereas
// updatePolicy is set on the controller and must survive for agent-owned containers too —
// that is precisely the topology #496 was reported against.
//
// Because it does hold agent-owned containers it must key on deriveContainerIdentityKey
// (`${agent}::${watcher}::${name}`, or the compose project/service form), not on the
// `watcher::name` toCacheKey the security-state cache still uses. That one can get away
// with the shorter key precisely because it only ever holds local containers; here, two
// agents each running a `local` watcher with a container named `myapp` would otherwise
// share one slot and leak one deployment's update policy into another's. The lifecycle
// cache below used to key on the shorter `watcher::name` form too — it is gated behind
// isLocalContainer, so two agents never collided — but roadmap 7-STORE slice 7 unified it
// onto the same identity key, so a container recreated under a new name (a compose service
// redeployed with a new container name, for instance) now inherits its predecessor's
// maturity clock the same way it already inherited the retained update policy.
type UpdatePolicyRetentionCacheEntry = {
  updatePolicyOverrides: container.ContainerUpdatePolicy;
  expiresAt: number;
  /**
   * #1280: canonical name of the container the entry was stashed from. Replicas of one
   * compose service share the identity key, and this is what tells them apart (see
   * takeIdentityRetainedUpdatePolicyEntry). Absent on an entry stashed before it was
   * recorded.
   */
  containerName?: string;
  /**
   * DR-147: Docker id of the container whose row the delete removed, when the delete
   * named it (the watcher drops a same-name stale row because it just discovered the
   * replacement). A re-insert of that very id under the same canonical name is the
   * renamed predecessor a still-running old container presents as, and must not
   * consume the stash meant for its replacement. Any other id may. Memory only, so a
   * restart falls back to the name-based match, and it lives on the entry so the TTL
   * and capacity pruning that remove the entry remove it too. Ids are the full Docker
   * ids the watcher reports, compared as-is.
   */
  excludedContainerId?: string;
};

const updatePolicyRetentionCache = new Map<string, UpdatePolicyRetentionCacheEntry>();

/**
 * DR-147: renamed predecessors a replacement has superseded, keyed by the old Docker id.
 * Independent of policy retention: a container with no overrides stashes nothing, and the
 * duplicate row it leaves behind is the same bug. Memory only; a restart falls back to the
 * rollback-name match in isRenamedPredecessorOfReplacement.
 */
const supersededPredecessors = new Map<string, { replacementId: string; expiresAt: number }>();

/**
 * The record of an undone update, held until the replacement is stored. A recreate arrives
 * through insertContainer, which cannot merge from its predecessor. Keyed by agent, watcher
 * and name, so one compose replica never takes another's.
 */
const retainedUpdateRollbacks = new Map<
  string,
  {
    updateRollback: container.ContainerUpdateRollbackState;
    removedContainerId?: string;
    expiresAt: number;
  }
>();

interface ContainerListPaginationOptions {
  limit?: number;
  offset?: number;
  sort?: (containers: container.Container[]) => container.Container[];
}

function toCacheKey(watcher, name) {
  return `${watcher}::${name}`;
}

/**
 * Signature of the update candidate a recreated container's stashed lifecycle
 * entry is compared against (see `deleteContainer`'s `replacementExpected`
 * stash and its `insertContainer` consumer). Defines "same candidate" via the
 * shared `getCandidateIdentityFields` (#568), which is also what
 * `hasCandidateIdentityChanged` (same-container-ID recheck path) and
 * `computeResultHash` (notification dedup) derive from — see that function's
 * docstring for why `created` only participates when no digest is available.
 */
function getResultSignature(c: { result?: container.ContainerResult }): string {
  const fields = getCandidateIdentityFields(c.result);
  return JSON.stringify({
    tag: fields.tag ?? null,
    digest: fields.digest ?? null,
    created: fields.created ?? null,
  });
}

export const SECURITY_STATE_CACHE_TTL_MS = toPositiveInteger(
  process.env.DD_SECURITY_STATE_CACHE_TTL_MS,
  DEFAULT_SECURITY_STATE_CACHE_TTL_MS,
);
export const CONTAINERS_QUERY_CACHE_MAX_ENTRIES = toPositiveInteger(
  process.env.DD_CONTAINERS_QUERY_CACHE_MAX_ENTRIES,
  DEFAULT_CONTAINERS_QUERY_CACHE_MAX_ENTRIES,
);
export const SECURITY_STATE_CACHE_MAX_ENTRIES = toPositiveInteger(
  process.env.DD_SECURITY_STATE_CACHE_MAX_ENTRIES,
  DEFAULT_SECURITY_STATE_CACHE_MAX_ENTRIES,
);
export const UPDATE_LIFECYCLE_CACHE_TTL_MS = toPositiveInteger(
  process.env.DD_UPDATE_LIFECYCLE_CACHE_TTL_MS,
  DEFAULT_UPDATE_LIFECYCLE_CACHE_TTL_MS,
);
export const UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES = toPositiveInteger(
  process.env.DD_UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES,
  DEFAULT_CACHE_MAX_ENTRIES,
);
export const UPDATE_POLICY_RETENTION_CACHE_TTL_MS = toPositiveInteger(
  process.env.DD_UPDATE_POLICY_RETENTION_CACHE_TTL_MS,
  DEFAULT_UPDATE_POLICY_RETENTION_CACHE_TTL_MS,
);
export const UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES = toPositiveInteger(
  process.env.DD_UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES,
  DEFAULT_CACHE_MAX_ENTRIES,
);

function pruneSecurityStateCache(nowMs = Date.now()) {
  securityStateCachePruneIterator = undefined;
  // Stryker disable next-line ArrayDeclaration: a stray oldest entry is the first one trimmed (or never reached), and only the newest MAX_ENTRIES active keys are ever kept
  const activeKeys = [];
  let activeStartIndex = 0;

  for (const [cacheKey, cacheEntry] of securityStateCache.entries()) {
    if (cacheEntry.expiresAt <= nowMs) {
      securityStateCache.delete(cacheKey);
      continue;
    }

    activeKeys.push(cacheKey);
    // Stryker disable next-line ArithmeticOperator: once the first trim happens the window stays at exactly the cap, so every later push over-flows under `length - start` and `length + start` alike
    if (activeKeys.length - activeStartIndex > SECURITY_STATE_CACHE_MAX_ENTRIES) {
      const oldestActiveCacheKey = activeKeys[activeStartIndex];
      activeStartIndex += 1;
      securityStateCache.delete(oldestActiveCacheKey);
    }
  }
}

function pruneSecurityStateCacheIncrementally(nowMs = Date.now()) {
  if (!securityStateCachePruneIterator) {
    // Reuse a persistent iterator so prune work is amortized across writes.
    securityStateCachePruneIterator = securityStateCache.entries();
  }

  let scannedEntryCount = 0;
  while (scannedEntryCount < SECURITY_STATE_CACHE_PRUNE_SCAN_BUDGET) {
    const nextEntry = securityStateCachePruneIterator.next();
    if (nextEntry.done) {
      securityStateCachePruneIterator = undefined;
      break;
    }

    const [cacheKey, cacheEntry] = nextEntry.value;
    if (cacheEntry.expiresAt <= nowMs) {
      securityStateCache.delete(cacheKey);
    }
    scannedEntryCount += 1;
  }
}

function enforceSecurityStateCacheSizeLimit() {
  while (securityStateCache.size > SECURITY_STATE_CACHE_MAX_ENTRIES) {
    const oldestCacheKey = securityStateCache.keys().next().value;
    if (oldestCacheKey === undefined) {
      break;
    }
    securityStateCache.delete(oldestCacheKey);
  }
}

function hasUnsafeQueryPathSegment(queryPath: string) {
  return queryPath.split('.').some((pathSegment) => UNSAFE_QUERY_PATH_SEGMENTS.has(pathSegment));
}

/**
 * Returns true if the value is a safe primitive for exact-match store filters.
 * Rejects non-null objects and arrays, which is how LokiJS operator objects
 * (e.g. `{$regex: '...'}`, `{$ne: null}`) arrive from untrusted query params.
 * null and undefined are allowed because they represent explicit absence/equality
 * comparisons that LokiJS handles as literal value matches.
 */
function isSafeContainerQueryValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean';
}

function getSafeContainerQueryEntries(query: Record<string, unknown> = {}) {
  return Object.keys(query)
    .filter(
      (queryKey) =>
        !hasUnsafeQueryPathSegment(queryKey) && isSafeContainerQueryValue(query[queryKey]),
    )
    .sort()
    .map((queryKey) => [queryKey, query[queryKey]] as [string, unknown]);
}

function getContainerQueryCacheKey(query: Record<string, unknown> = {}) {
  const queryEntries = getSafeContainerQueryEntries(query);
  return JSON.stringify(queryEntries);
}

function cloneContainers(containersToClone) {
  return containersToClone.map((container) => cloneContainer(container));
}

export function cloneContainer(containerToClone) {
  const clonedContainer = structuredClone(containerToClone);
  if (
    clonedContainer &&
    typeof clonedContainer === 'object' &&
    typeof containerToClone.resultChanged === 'function'
  ) {
    // resultChanged lives as a non-enumerable function on validated containers, so
    // structuredClone skips it. Re-attach (non-enumerable) so consumers that call
    // existing.resultChanged(other) keep working on the clone.
    Object.defineProperty(clonedContainer, 'resultChanged', {
      value: containerToClone.resultChanged,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  return clonedContainer;
}

function normalizeContainerListPaginationOptions(pagination: ContainerListPaginationOptions = {}): {
  limit: number;
  offset: number;
} {
  const rawLimit = pagination.limit;
  const rawOffset = pagination.offset;
  // Number.isFinite is false for every non-number, so no typeof check is needed.
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.trunc(rawLimit as number)) : 0;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset as number)) : 0;

  return { limit, offset };
}

function applyContainerListPagination(
  containersToPaginate: container.Container[],
  pagination: ContainerListPaginationOptions = {},
): container.Container[] {
  const { limit, offset } = normalizeContainerListPaginationOptions(pagination);
  const orderedContainers = pagination.sort
    ? pagination.sort([...containersToPaginate])
    : containersToPaginate;

  if (limit === 0 && offset === 0) {
    return orderedContainers;
  }
  if (limit === 0) {
    return orderedContainers.slice(offset);
  }
  return orderedContainers.slice(offset, offset + limit);
}

function getValueByPath(source, path) {
  if (hasUnsafeQueryPathSegment(path)) {
    return undefined;
  }
  const pathSegments = path.split('.');
  let currentValue: Record<string, unknown> | unknown = source;

  for (const pathSegment of pathSegments) {
    if (!currentValue || typeof currentValue !== 'object') {
      return undefined;
    }
    currentValue = (currentValue as Record<string, unknown>)[pathSegment];
  }

  return currentValue;
}

function parseContainerQueryCacheKey(cacheKey) {
  try {
    const parsedCacheKey = JSON.parse(cacheKey);
    if (!Array.isArray(parsedCacheKey)) {
      return undefined;
    }

    const queryEntries = [];
    for (const parsedEntry of parsedCacheKey) {
      if (
        !Array.isArray(parsedEntry) ||
        parsedEntry.length !== 2 ||
        // Stryker disable next-line ConditionalExpression: a non-string path makes hasUnsafeQueryPathSegment throw on `.split`, and the catch below returns the same undefined
        typeof parsedEntry[0] !== 'string' ||
        hasUnsafeQueryPathSegment(parsedEntry[0])
      ) {
        return undefined;
      }
      queryEntries.push([parsedEntry[0], parsedEntry[1]]);
    }
    return queryEntries;
  } catch {
    // A malformed or unsafe query returns undefined, like the explicit returns above.
  }
  return undefined;
}

function getContainersQueryIndexValueKey(value) {
  try {
    const serializedValue = JSON.stringify(value);
    return serializedValue === undefined ? '__undefined__' : serializedValue;
  } catch {
    return `__nonjson__:${String(value)}`;
  }
}

function isContainerQueryControlKey(queryPath: string) {
  return CONTAINER_QUERY_CONTROL_KEYS.has(queryPath);
}

function indexContainerQueryCacheKey(cacheKey) {
  const queryEntries = parseContainerQueryCacheKey(cacheKey);
  containersQueryCacheParsedEntries.set(cacheKey, queryEntries ?? null);

  if (!queryEntries) {
    containersQueryCacheMalformedKeys.add(cacheKey);
    return;
  }

  if (
    queryEntries.length === 0 ||
    queryEntries.some(([queryPath]) => isContainerQueryControlKey(queryPath))
  ) {
    containersQueryCacheAlwaysInvalidateKeys.add(cacheKey);
    return;
  }

  for (const [queryPath, queryValue] of queryEntries) {
    const valueKey = getContainersQueryIndexValueKey(queryValue);
    let pathValueMap = containersQueryCacheReverseIndex.get(queryPath);
    if (!pathValueMap) {
      pathValueMap = new Map();
      containersQueryCacheReverseIndex.set(queryPath, pathValueMap);
    }
    let indexedCacheKeys = pathValueMap.get(valueKey);
    if (!indexedCacheKeys) {
      indexedCacheKeys = new Set();
      pathValueMap.set(valueKey, indexedCacheKeys);
    }
    indexedCacheKeys.add(cacheKey);
  }
}

function unindexContainerQueryCacheKey(cacheKey) {
  const queryEntries = containersQueryCacheParsedEntries.get(cacheKey);
  containersQueryCacheParsedEntries.delete(cacheKey);
  containersQueryCacheMalformedKeys.delete(cacheKey);
  containersQueryCacheAlwaysInvalidateKeys.delete(cacheKey);

  if (!queryEntries) {
    return;
  }

  for (const [queryPath, queryValue] of queryEntries) {
    const valueKey = getContainersQueryIndexValueKey(queryValue);
    const pathValueMap = containersQueryCacheReverseIndex.get(queryPath);
    if (!pathValueMap) {
      continue;
    }
    const indexedCacheKeys = pathValueMap.get(valueKey);
    if (!indexedCacheKeys) {
      continue;
    }
    indexedCacheKeys.delete(cacheKey);
    if (indexedCacheKeys.size === 0) {
      pathValueMap.delete(valueKey);
    }
    if (pathValueMap.size === 0) {
      containersQueryCacheReverseIndex.delete(queryPath);
    }
  }
}

function deleteContainersQueryCacheEntry(cacheKey) {
  containersQueryCache.delete(cacheKey);
  unindexContainerQueryCacheKey(cacheKey);
}

function clearContainersQueryCacheState() {
  containersQueryCache.clear();
  containersQueryCacheReverseIndex.clear();
  containersQueryCacheAlwaysInvalidateKeys.clear();
  containersQueryCacheMalformedKeys.clear();
  containersQueryCacheParsedEntries.clear();
}

function collectIndexedContainersCacheKeysForContainer(
  containerToMatch,
  keysToCollect: Set<string>,
) {
  if (!containerToMatch || typeof containerToMatch !== 'object') {
    return;
  }

  for (const [queryPath, pathValueMap] of containersQueryCacheReverseIndex.entries()) {
    const valueKey = getContainersQueryIndexValueKey(getValueByPath(containerToMatch, queryPath));
    const indexedCacheKeys = pathValueMap.get(valueKey);
    if (!indexedCacheKeys) {
      continue;
    }
    for (const cacheKey of indexedCacheKeys) {
      keysToCollect.add(cacheKey);
    }
  }
}

function containerMatchesQuery(containerToMatch, queryEntries) {
  if (!containerToMatch || typeof containerToMatch !== 'object') {
    return false;
  }

  return queryEntries.every(
    ([queryKey, queryValue]) => getValueByPath(containerToMatch, queryKey) === queryValue,
  );
}

function invalidateContainersCache() {
  clearContainersQueryCacheState();
}

function invalidateContainersCacheForMutation(containerBefore, containerAfter) {
  // Stryker disable next-line ConditionalExpression,BlockStatement: pure fast path; every index set only holds keys of live cache entries, so with an empty cache the scans below find nothing to invalidate
  if (containersQueryCache.size === 0) {
    return;
  }

  const candidateCacheKeys = new Set<string>();
  collectIndexedContainersCacheKeysForContainer(containerBefore, candidateCacheKeys);
  collectIndexedContainersCacheKeysForContainer(containerAfter, candidateCacheKeys);

  const cacheKeysToInvalidate = new Set<string>();
  for (const cacheKey of containersQueryCacheMalformedKeys.values()) {
    cacheKeysToInvalidate.add(cacheKey);
  }
  for (const cacheKey of containersQueryCacheAlwaysInvalidateKeys.values()) {
    cacheKeysToInvalidate.add(cacheKey);
  }

  for (const cacheKey of candidateCacheKeys.values()) {
    const queryEntries = containersQueryCacheParsedEntries.get(cacheKey);
    if (!queryEntries) {
      cacheKeysToInvalidate.add(cacheKey);
      continue;
    }
    if (
      containerMatchesQuery(containerBefore, queryEntries) ||
      containerMatchesQuery(containerAfter, queryEntries)
    ) {
      cacheKeysToInvalidate.add(cacheKey);
    }
  }

  for (const cacheKey of cacheKeysToInvalidate.values()) {
    deleteContainersQueryCacheEntry(cacheKey);
  }
}

function setContainersQueryCache(cacheKey, cacheValue) {
  const cacheEntryExists = containersQueryCache.has(cacheKey);
  if (cacheEntryExists) {
    deleteContainersQueryCacheEntry(cacheKey);
  } else {
    while (containersQueryCache.size >= CONTAINERS_QUERY_CACHE_MAX_ENTRIES) {
      const oldestCacheKey = containersQueryCache.keys().next().value;
      if (oldestCacheKey === undefined) {
        break;
      }
      deleteContainersQueryCacheEntry(oldestCacheKey);
    }
  }
  containersQueryCache.set(cacheKey, cacheValue);
  indexContainerQueryCacheKey(cacheKey);

  // Defensive cap enforcement in case iterator anomalies prevent pre-insert eviction.
  while (containersQueryCache.size > CONTAINERS_QUERY_CACHE_MAX_ENTRIES) {
    const oldestCacheKey = containersQueryCache.keys().next().value;
    if (oldestCacheKey === undefined) {
      break;
    }
    deleteContainersQueryCacheEntry(oldestCacheKey);
  }
}

export function cacheSecurityState(watcher, name, security) {
  const cacheKey = toCacheKey(watcher, name);
  const nowMs = Date.now();
  // Re-inserting moves the entry to the newest position; deleting a missing key is a no-op.
  securityStateCache.delete(cacheKey);
  securityStateCache.set(cacheKey, {
    security,
    expiresAt: nowMs + SECURITY_STATE_CACHE_TTL_MS,
  });
  enforceSecurityStateCacheSizeLimit();
  pruneSecurityStateCacheIncrementally(nowMs);
}

export function getCachedSecurityState(watcher, name) {
  const cacheKey = toCacheKey(watcher, name);
  const cacheEntry = securityStateCache.get(cacheKey);
  if (!cacheEntry) {
    return undefined;
  }
  if (cacheEntry.expiresAt <= Date.now()) {
    securityStateCache.delete(cacheKey);
    return undefined;
  }
  return cacheEntry.security;
}

export function clearCachedSecurityState(watcher, name) {
  securityStateCache.delete(toCacheKey(watcher, name));
}

export function clearAllCachedSecurityState() {
  securityStateCache.clear();
  securityStateCachePruneIterator = undefined;
}

export function markPendingFreshStateAfterManualUpdate(
  containerIdentity: Partial<Pick<container.Container, 'agent' | 'watcher' | 'name'>>,
  clearedAtMs = Date.now(),
) {
  const cacheKey = toContainerFreshStateKey(containerIdentity);
  if (!cacheKey) {
    return;
  }
  pendingFreshStateAfterManualUpdate.set(cacheKey, clearedAtMs);
}

export function getPendingFreshStateAfterManualUpdateAt(
  containerIdentity: Partial<Pick<container.Container, 'agent' | 'watcher' | 'name'>>,
) {
  const cacheKey = toContainerFreshStateKey(containerIdentity);
  // Stryker disable next-line ConditionalExpression,BlockStatement: markPendingFreshStateAfterManualUpdate never stores an undefined key, so the lookup below returns undefined for an invalid identity anyway; the guard only satisfies the Map key type
  if (!cacheKey) {
    return undefined;
  }
  return pendingFreshStateAfterManualUpdate.get(cacheKey);
}

export function clearPendingFreshStateAfterManualUpdate(
  containerIdentity: Partial<Pick<container.Container, 'agent' | 'watcher' | 'name'>>,
) {
  const cacheKey = toContainerFreshStateKey(containerIdentity);
  // Stryker disable next-line ConditionalExpression,BlockStatement: deleting an undefined key is a no-op because the map never holds one; the guard only satisfies the Map key type
  if (!cacheKey) {
    return;
  }
  pendingFreshStateAfterManualUpdate.delete(cacheKey);
}

function normalizeValue(current: unknown): unknown {
  if (Array.isArray(current)) {
    return current.map(normalizeValue);
  }

  if (current && typeof current === 'object') {
    return Object.keys(current)
      .sort()
      .reduce<Record<string, unknown>>((normalized, key) => {
        normalized[key] = normalizeValue(current[key]);
        return normalized;
      }, {});
  }

  return current;
}

function stableSerialize(value: unknown): string {
  const normalizedValue = normalizeValue(value);
  return normalizedValue === undefined
    ? STABLE_UNDEFINED_SENTINEL
    : JSON.stringify(normalizedValue);
}

function hashSecurityState(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value)).digest('hex');
}

const EMPTY_SECURITY_STATE_HASH = hashSecurityState(undefined);

function getSecurityStateHash(value: unknown): string {
  if (!value || typeof value !== 'object') {
    // Stryker disable next-line ConditionalExpression: EMPTY_SECURITY_STATE_HASH is hashSecurityState(undefined), a pure function, so the shortcut only skips a recomputation
    return value === undefined ? EMPTY_SECURITY_STATE_HASH : hashSecurityState(value);
  }

  const cachedHash = securityStateObjectHashCache.get(value);
  if (cachedHash) {
    return cachedHash;
  }

  const computedHash = hashSecurityState(value);
  securityStateObjectHashCache.set(value, computedHash);
  return computedHash;
}

function getStoredContainerSecurityStateHash(
  containerToHash: Pick<container.Container, 'id' | 'security'> | undefined,
): string {
  if (!containerToHash) {
    return EMPTY_SECURITY_STATE_HASH;
  }

  const cachedHash = containerSecurityStateHashCache.get(containerToHash.id);
  // Stryker disable next-line ConditionalExpression,BlockStatement: memoization only; every write stores getSecurityStateHash(security) for the id, and the entry is dropped on delete, so recomputing gives the same hash
  if (cachedHash) {
    return cachedHash;
  }

  const computedHash = getSecurityStateHash(containerToHash.security);
  containerSecurityStateHashCache.set(containerToHash.id, computedHash);
  return computedHash;
}

function storeContainerSecurityStateHash(
  containerToHash: Pick<container.Container, 'id' | 'security'>,
): string {
  const computedHash = getSecurityStateHash(containerToHash.security);
  containerSecurityStateHashCache.set(containerToHash.id, computedHash);
  return computedHash;
}

function hasContainerChangedWithSecurityHashes(
  existing: container.Container,
  incoming: container.Container,
  existingSecurityHash: string,
  incomingSecurityHash: string,
): boolean {
  if (existing.updateAvailable !== incoming.updateAvailable) {
    return true;
  }
  if (existing.result?.tag !== incoming.result?.tag) {
    return true;
  }
  if (existing.result?.digest !== incoming.result?.digest) {
    return true;
  }
  if (existing.status !== incoming.status) {
    return true;
  }
  if (existing.health !== incoming.health) {
    return true;
  }
  if (existing.name !== incoming.name) {
    return true;
  }
  if (existing.error?.message !== incoming.error?.message) {
    return true;
  }
  if (existing.image?.tag?.value !== incoming.image?.tag?.value) {
    return true;
  }
  if (getUpdatePolicyComparisonKey(existing) !== getUpdatePolicyComparisonKey(incoming)) {
    return true;
  }
  if (getReleaseNotesComparisonKey(existing) !== getReleaseNotesComparisonKey(incoming)) {
    return true;
  }
  if (getLabelOwnedComparisonKey(existing) !== getLabelOwnedComparisonKey(incoming)) {
    return true;
  }
  if (existingSecurityHash !== incomingSecurityHash) {
    return true;
  }
  return false;
}

/**
 * Release notes can land after the scan that persisted the result (the watcher stops
 * waiting on a slow provider), and the UI only learns about them from a container-updated
 * event, so they count as a change.
 */
function getReleaseNotesComparisonKey(containerToCompare: container.Container): string {
  return JSON.stringify([
    containerToCompare.sourceRepo ?? null,
    containerToCompare.currentReleaseNotes ?? null,
    containerToCompare.result?.releaseNotes ?? null,
  ]);
}

/**
 * Spec 7.5: the effective label-owned values and where each came from. Icon, routing and
 * dependency changes leave every other compared field alone, and the UI still needs its
 * container-updated event.
 */
function getLabelOwnedComparisonKey(containerToCompare: container.Container): string {
  return JSON.stringify({
    fields: pickLabelOwnedFlat(containerToCompare),
    sources: containerToCompare.labelOwned?.sources ?? null,
  });
}

function getUpdatePolicyComparisonKey(containerToCompare: container.Container): string {
  const normalizePolicy = (policy: container.ContainerUpdatePolicy | undefined) => ({
    maturityMode: policy?.maturityMode ?? null,
    maturityMinAgeDays: policy?.maturityMinAgeDays ?? null,
    skipTags: policy?.skipTags ? [...policy.skipTags].sort() : null,
    skipDigests: policy?.skipDigests ? [...policy.skipDigests].sort() : null,
    snoozeUntil: policy?.snoozeUntil ?? null,
  });
  const normalizeDeclarative = (
    policy: container.ContainerDeclarativeUpdatePolicy | undefined,
  ) => ({
    maturityMode: policy?.maturityMode ?? null,
    maturityMinAgeDays: policy?.maturityMinAgeDays ?? null,
    skipTags: policy?.skipTags ? [...policy.skipTags].sort() : null,
    skipDigests: policy?.skipDigests ? [...policy.skipDigests].sort() : null,
  });
  const groupPolicy = containerToCompare.groupPolicy;
  return JSON.stringify({
    effective: normalizePolicy(containerToCompare.updatePolicy),
    tagMinimumAges: getMaturityLabelAges(containerToCompare.labels),
    // Stryker disable next-line EqualityOperator: the key is only compared for equality between two containers, and negating the flag consistently on both sides keeps every pair's verdict
    hasDeclarative: containerToCompare.updatePolicyDeclarative !== undefined,
    declarative: {
      env: normalizeDeclarative(containerToCompare.updatePolicyDeclarative?.env),
      label: normalizeDeclarative(containerToCompare.updatePolicyDeclarative?.label),
    },
    // Stryker disable next-line EqualityOperator: same argument as hasDeclarative, the flag is only ever compared between two keys built the same way
    hasOverrides: containerToCompare.updatePolicyOverrides !== undefined,
    overrides: normalizePolicy(containerToCompare.updatePolicyOverrides),
    sources: containerToCompare.updatePolicySources ?? {},
    // Spec 7.3: an actions-only policy change leaves every field above alone, and the
    // UI still needs its container-updated event.
    groupPolicy: groupPolicy
      ? { id: groupPolicy.id, revision: groupPolicy.revision, actions: groupPolicy.actions }
      : null,
  });
}

/**
 * Determine whether an incoming container health read represents a fresh
 * "entered unhealthy" transition worth notifying about. Edge-triggered: once
 * a container's stored health is 'unhealthy', later polls/events that still
 * read 'unhealthy' do not re-fire. A container with no prior baseline (first
 * observation, e.g. a fresh `insertContainer`) never fires, and neither does
 * one whose existing health was never observed (`undefined` — a record
 * predating health tracking) — "entered unhealthy" implies a transition that
 * was actually observed, so a record with no observed baseline has none to
 * transition from. This baseline check runs before the restart exception
 * below: a restart can only re-fire a NEW episode of an OBSERVED unhealthy
 * baseline, so it must not fire on the first-ever observed unhealthy either.
 * Once a baseline exists, a restart is only inferable when BOTH the existing
 * and incoming records carry `details.startedAt` — a `startedAt` appearing
 * for the first time on a pre-existing record (e.g. a store written by an
 * older version that never inspected on the cron leg) is first-capture, not
 * a restart. When both sides do carry it and it differs, the restart is
 * always eligible to fire its own transition, even if the previous
 * observation was also 'unhealthy' (fast-crash-loop, two distinct episodes).
 */
function getHealthTransition(
  existing: container.Container | undefined,
  incoming: container.Container,
): 'entered-unhealthy' | undefined {
  if (incoming.health !== 'unhealthy') {
    return undefined;
  }
  if (!existing) {
    return undefined;
  }
  if (existing.health === undefined) {
    return undefined;
  }
  const restarted =
    Boolean(incoming.details?.startedAt) &&
    Boolean(existing.details?.startedAt) &&
    // Stryker disable next-line OptionalChaining: the two Boolean checks above already guarantee both details objects exist
    existing.details?.startedAt !== incoming.details?.startedAt;
  if (restarted) {
    return 'entered-unhealthy';
  }
  return existing.health !== 'unhealthy' ? 'entered-unhealthy' : undefined;
}

/**
 * Detach the transient failing streak from a validated container so it rides
 * the health-status event but never reaches the row, the cache or other events.
 */
function takeHealthFailingStreak(containerToTake: container.Container): number | undefined {
  const failingStreak = containerToTake.healthFailingStreak;
  delete containerToTake.healthFailingStreak;
  return failingStreak;
}

/**
 * Emit a typed health-status change when the stored status really moved.
 * Edge-triggered against the stored record (`none` stands for no healthcheck or
 * none observed yet), so a repeated status never re-emits and a container first
 * seen unhealthy still counts. Every watcher and agent write passes through the
 * store, which makes this the one place a controller sees all of them.
 */
function emitHealthStatusChangeIfChanged(
  existing: container.Container | undefined,
  incoming: container.Container,
  failingStreak: number | undefined,
): void {
  const previousHealth = existing?.health ?? 'none';
  const health = incoming.health ?? 'none';
  if (previousHealth === health || isRollbackContainerName(incoming.name)) {
    return;
  }
  void emitContainerHealthStatusChange({
    containerId: incoming.id,
    containerName: incoming.name,
    container: redactContainerRuntimeEnv({ ...incoming }),
    watcher: incoming.watcher,
    ...(incoming.agent ? { agent: incoming.agent } : {}),
    previousHealth,
    health,
    ...(failingStreak !== undefined ? { failingStreak } : {}),
    timestamp: new Date().toISOString(),
  });
}

/**
 * Check whether meaningful container state changed between the existing record
 * and the incoming update.  Returns false when nothing actionable changed
 * (e.g. same data re-polled with only LokiJS timestamp metadata differing).
 */
export function hasContainerChanged(
  existing: container.Container,
  incoming: container.Container,
): boolean {
  return hasContainerChangedWithSecurityHashes(
    existing,
    incoming,
    getSecurityStateHash(existing.security),
    getSecurityStateHash(incoming.security),
  );
}

function getUpdateDetectedAt(containerCurrent, containerNext) {
  return getUpdateLifecycleTimestamp(containerCurrent, containerNext, 'updateDetectedAt');
}

function getFirstSeenAt(containerCurrent, containerNext) {
  return getUpdateLifecycleTimestamp(containerCurrent, containerNext, 'firstSeenAt');
}

/**
 * Age each update candidate from its own first sighting, so a fallback candidate chosen in the
 * primary's place doesn't inherit the primary's age. Stored beside the candidate in the result
 * (the way the primary's `firstSeenAt` sits on the container) and carried over while the same
 * tag and digest stay on offer. A record with no per-candidate data, or a stored record that
 * had no update, starts each candidate at now: no recorded age fails closed.
 */
function stampUpdateCandidatesFirstSeen(containerCurrent, containerNext) {
  const candidates = containerNext.result?.updateCandidates;
  if (!candidates) {
    return;
  }
  containerNext.result.updateCandidates = stampCandidateFirstSeen(
    containerCurrent && hasRawUpdate(containerCurrent)
      ? // Stryker disable next-line OptionalChaining: hasRawUpdate is false without a result, so it exists here
        containerCurrent.result?.updateCandidates
      : undefined,
    candidates,
    new Date().toISOString(),
  );
}

function getUpdateLifecycleTimestamp(containerCurrent, containerNext, timestampField) {
  // Gate on raw-update presence, not the suppression-aware updateAvailable getter.
  // In mature mode updateAvailable is false (suppressed) until the window passes,
  // but we still need to stamp the timestamp so the maturity clock can start.
  if (!hasRawUpdate(containerNext)) {
    return undefined;
  }

  // Restart the clock when the candidate update itself changed (new digest/tag)
  // versus the stored record, so a fresh image soaks for the full maturity window
  // instead of inheriting the previous candidate's elapsed time. This must run
  // before the timestamp-preserve below: in the local watch path containerNext
  // carries the prior updateDetectedAt, which would otherwise short-circuit here.
  // Compares candidate identity (tag/digest) only — display metadata like
  // suggestedTag/created can wobble between scans (a recheck bypasses the
  // registry poll cache) without the candidate itself changing, and must not
  // falsely restart the maturity soak.
  if (
    containerCurrent &&
    hasRawUpdate(containerCurrent) &&
    hasCandidateIdentityChanged(containerCurrent.result, containerNext.result)
  ) {
    return new Date().toISOString();
  }

  // Both containers are validated, and the schema takes only non-empty ISO dates.
  if (typeof containerNext[timestampField] === 'string') {
    return containerNext[timestampField];
  }

  if (!containerCurrent) {
    return new Date().toISOString();
  }

  if (!hasRawUpdate(containerCurrent)) {
    return new Date().toISOString();
  }

  if (typeof containerCurrent[timestampField] === 'string') {
    return containerCurrent[timestampField];
  }

  return new Date().toISOString();
}

/**
 * Stamp/preserve the `maturityGatePendingSince` marker used by the
 * maturity-cleared notification (`app/maturity/gate-watch.ts`) to detect the
 * moment a previously maturity-suppressed update becomes applicable.
 *
 * Unlike `getUpdateLifecycleTimestamp`, this does NOT clear the marker just
 * because the maturity clock has elapsed — that transition ("the gate
 * opened") is the detection helper's job to observe and clear exactly once,
 * paired with emitting the notification. This function only clears the
 * marker when the raw update itself disappears, and (re)stamps it to now
 * when the container is newly (or still, on a fresh candidate) suppressed
 * specifically by the maturity gate.
 */
function getMaturityGatePendingSince(containerCurrent, containerNext) {
  if (!hasRawUpdate(containerNext)) {
    return undefined;
  }

  // Candidate identity change mid-soak restarts the pending marker in step
  // with updateDetectedAt's own reset above.
  if (
    containerCurrent &&
    hasRawUpdate(containerCurrent) &&
    hasCandidateIdentityChanged(containerCurrent.result, containerNext.result)
  ) {
    return isMaturityGatePending(containerNext) ? new Date().toISOString() : undefined;
  }

  if (typeof containerNext.maturityGatePendingSince === 'string') {
    return containerNext.maturityGatePendingSince;
  }

  if (containerCurrent && typeof containerCurrent.maturityGatePendingSince === 'string') {
    return containerCurrent.maturityGatePendingSince;
  }

  return isMaturityGatePending(containerNext) ? new Date().toISOString() : undefined;
}

/**
 * The `containers` table's columns, in the fixed order every INSERT/UPDATE
 * binds its parameters in (roadmap 7-STORE, slice 8). `id` is first because
 * it is also the row-identity WHERE-clause parameter; callers that build an
 * UPDATE slice it off before appending it back at the end.
 */
const CONTAINER_COLUMNS = [
  'id',
  'identity_key',
  'name',
  'display_name',
  'display_icon',
  'status',
  'health',
  'watcher',
  'agent',
  'update_available',
  'update_kind',
  'update_detected_at',
  'first_seen_at',
  'maturity_gate_pending_since',
  'image_name',
  'image_tag_value',
  'image_digest_value',
  'error_message',
  'security_state_hash',
  'image',
  'result',
  'update_kind_detail',
  'security',
  'update_policy',
  'update_policy_declarative',
  'update_policy_overrides',
  'update_policy_sources',
  'update_rollback',
  'details',
  'labels',
  'link_config',
  'tag_config',
  'trigger_config',
  'source_repo',
  'current_release_notes',
  'dependency_config',
  'group_policy',
  'label_owned',
] as const;

type ContainerColumn = (typeof CONTAINER_COLUMNS)[number];
type ContainerRow = Record<ContainerColumn, string | number | null>;

// Stryker disable next-line MethodExpression: keeping `id` in the SET list would only rewrite the row's id to itself
const CONTAINER_UPDATE_COLUMNS = CONTAINER_COLUMNS.filter(
  (column): column is Exclude<ContainerColumn, 'id'> => column !== 'id',
);

const CONTAINER_INSERT_SQL = `INSERT INTO containers (${CONTAINER_COLUMNS.join(', ')}) VALUES (${CONTAINER_COLUMNS.map(() => '?').join(', ')})`;
const CONTAINER_UPDATE_SQL = `UPDATE containers SET ${CONTAINER_UPDATE_COLUMNS.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`;
const CONTAINER_SELECT_ALL_SQL = 'SELECT * FROM containers';
const CONTAINER_SELECT_BY_ID_SQL = 'SELECT * FROM containers WHERE id = ?';
const CONTAINER_DELETE_BY_ID_SQL = 'DELETE FROM containers WHERE id = ?';
// #1280: the columns an identity-sibling lookup needs and no others. Scoped to one
// watcher on one agent in SQL (both are part of every identity key), read in insertion
// order, and never touching the large JSON columns (security, details, result).
const CONTAINER_SELECT_IDENTITY_SIBLING_CANDIDATES_SQL =
  "SELECT id, name, watcher, agent, labels, update_policy, update_policy_declarative, update_policy_overrides FROM containers WHERE watcher = ? AND COALESCE(agent, '') = ? ORDER BY rowid";
// Spec 7.3: what group-policy re-resolution and startup reconciliation need to decide
// whether a record is theirs to rewrite, without validating every row in full.
const CONTAINER_SELECT_GROUP_POLICY_STATE_SQL =
  'SELECT id, labels, group_policy, update_policy_sources FROM containers ORDER BY rowid';

function toStoredJson(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function fromStoredJson<T>(value: string | number | null): T | undefined {
  // Stryker disable next-line ConditionalExpression: SELECT * returns every column and SQLite reports NULL as null, so `undefined` never arrives; the check only covers the optional typing of a row field
  return value === null || value === undefined ? undefined : (JSON.parse(String(value)) as T);
}

function toOptionalStoredString(value: string | number | null): string | undefined {
  // Stryker disable next-line ConditionalExpression: same as fromStoredJson, a stored column is null, never undefined
  return value === null || value === undefined ? undefined : String(value);
}

/**
 * Build the parameter values for one INSERT/UPDATE, in `CONTAINER_COLUMNS`
 * order. Called with an already-`validateContainer()`-d container, so every
 * getter-backed derived field (`updateAvailable`, `updateKind`, `link`,
 * `tagPinned`/`tagPinGated`, `updateAge`, `updateMaturityLevel`) has already
 * been recomputed from the canonical fields this function reads. Those
 * derived fields are never read back out of the row: `rowToContainer` below
 * reconstructs only the canonical inputs and lets `validateContainer`
 * recompute them again on the way out, so their storage here exists purely
 * to satisfy the promoted `update_available`/`update_kind` columns' role as
 * SQL filter targets (see `getCachedOrComputedContainersByQuery`).
 *
 * `securityHash` is threaded in rather than recomputed here because the
 * caller already knows whether the incoming write carries a security update
 * or must keep reusing the cached hash of the previously stored value (see
 * `getStoredContainerSecurityStateHash`/`storeContainerSecurityStateHash`).
 */
function containerToRow(c: container.Container, securityHash: string): ContainerRow {
  const linkConfig = {
    link: c.link,
    linkTemplate: c.linkTemplate,
    linkDocTemplate: c.linkDocTemplate,
    linkChangelogTemplate: c.linkChangelogTemplate,
    linkUpstreamTemplate: c.linkUpstreamTemplate,
    portLabel: c.portLabel,
  };
  const tagConfig = {
    includeTags: c.includeTags,
    excludeTags: c.excludeTags,
    transformTags: c.transformTags,
    tagFamily: c.tagFamily,
    tagPinInfo: c.tagPinInfo,
    tagCeiling: c.tagCeiling,
    tagStops: c.tagStops,
  };
  const triggerConfig = {
    actionTriggerInclude: c.actionTriggerInclude,
    actionTriggerExclude: c.actionTriggerExclude,
    notificationTriggerInclude: c.notificationTriggerInclude,
    notificationTriggerExclude: c.notificationTriggerExclude,
    actionTriggerAuto: c.actionTriggerAuto,
    triggerInclude: c.triggerInclude,
    triggerExclude: c.triggerExclude,
  };
  const dependencyConfig = {
    dependsOn: c.dependsOn,
    // The column keeps the declared source, as builds before overrides read it: an
    // `override` here would fail their schema on every read. The read derives it.
    dependsOnSource:
      c.dependsOnSource === 'override'
        ? toDeclaredDependencySource(c.labelOwned?.declaredSources.dependsOn)
        : c.dependsOnSource,
    dependsOnAction: c.dependsOnAction,
  };

  return {
    id: c.id,
    identity_key: c.identityKey as string,
    name: c.name,
    display_name: c.displayName,
    display_icon: c.displayIcon,
    status: c.status,
    health: c.health ?? null,
    watcher: c.watcher,
    agent: c.agent ?? null,
    update_available: c.updateAvailable ? 1 : 0,
    update_kind: c.updateKind.kind,
    update_detected_at: c.updateDetectedAt ?? null,
    first_seen_at: c.firstSeenAt ?? null,
    maturity_gate_pending_since: c.maturityGatePendingSince ?? null,
    image_name: c.image.name,
    image_tag_value: c.image.tag.value,
    image_digest_value: c.image.digest.value ?? null,
    error_message: c.error?.message ?? null,
    security_state_hash: securityHash,
    image: JSON.stringify(c.image),
    result: toStoredJson(c.result),
    update_kind_detail: JSON.stringify(c.updateKind),
    security: toStoredJson(c.security),
    update_policy: toStoredJson(c.updatePolicy),
    update_policy_declarative: toStoredJson(c.updatePolicyDeclarative),
    update_policy_overrides: toStoredJson(c.updatePolicyOverrides),
    update_policy_sources: toStoredJson(c.updatePolicySources),
    update_rollback: toStoredJson(c.updateRollback),
    // #1523: sensitive env values never reach disk.
    details: toStoredJson(redactRuntimeDetailsForStorage(c.details)),
    labels: toStoredJson(c.labels),
    link_config: toStoredJson(linkConfig),
    tag_config: toStoredJson(tagConfig),
    trigger_config: toStoredJson(triggerConfig),
    source_repo: c.sourceRepo ?? null,
    current_release_notes: toStoredJson(c.currentReleaseNotes),
    dependency_config: toStoredJson(dependencyConfig),
    group_policy: toStoredJson(c.groupPolicy),
    label_owned: toStoredJson(c.labelOwned),
  };
}

function insertContainerRow(c: container.Container, securityHash: string): void {
  const row = containerToRow(c, securityHash);
  db.prepare(CONTAINER_INSERT_SQL).run(...CONTAINER_COLUMNS.map((column) => row[column]));
}

function updateContainerRow(c: container.Container, securityHash: string): void {
  const row = containerToRow(c, securityHash);
  db.prepare(CONTAINER_UPDATE_SQL).run(
    ...CONTAINER_UPDATE_COLUMNS.map((column) => row[column]),
    row.id,
  );
}

/**
 * Read a stored state document without ever throwing. A NULL column is a row no override
 * has reached and has no state. Anything else is a row an override applied to, so what
 * cannot be read is rebuilt rather than dropped: a field with no override reads its value
 * from the row (that is the declared value), and a field an override is hiding stays unset
 * until the next declared write, because the row's value there is the override, not the label.
 */
function readStoredLabelOwned(
  stored: string | number | null,
  flat: Record<string, unknown>,
  overrides: ReturnType<typeof getLabelOverrideFieldsFor>,
): LabelOwnedState | undefined {
  // Stryker disable next-line ConditionalExpression: a stored column is null, never undefined (see fromStoredJson)
  if (stored === null || stored === undefined) {
    return undefined;
  }
  let document: unknown;
  try {
    document = fromStoredJson(stored);
  } catch {
    // Unreadable JSON leaves `document` undefined, which parseLabelOwnedState rebuilds from.
  }
  const { state, unknown } = parseLabelOwnedState(document);
  if (unknown.length === 0) {
    return state;
  }
  if (overrides === undefined) {
    // Nothing hides the row's values, so it is as pristine as a row that never had state.
    return undefined;
  }
  const declared = { ...state.declared } as Record<string, unknown>;
  for (const field of unknown) {
    if (overrides[field] === undefined && flat[field] !== undefined) {
      declared[field] = structuredClone(flat[field]);
    }
  }
  const inferred = inferDeclaredSources(
    declared as LabelOwnedDeclared,
    flat as Pick<container.Container, 'name' | 'labels'>,
    toDeclaredDependencySource(flat.dependsOnSource),
  );
  const declaredSources = { ...state.declaredSources };
  for (const field of unknown) {
    declaredSources[field] = inferred[field];
  }
  return buildLabelOwnedState(declared as LabelOwnedDeclared, declaredSources, overrides);
}

/**
 * Reconstruct the pre-`validate()` shape of a container from a stored row:
 * every canonical (non-derived) field the row carries, with the four
 * grouped JSON columns unpacked back onto their individual fields. Passed
 * straight to `validateContainer`, which recomputes every derived field
 * (`identityKey`, `updateAvailable`, `updateKind`, `link`, `tagPinned`,
 * `tagPinGated`, `updateAge`, `updateMaturityLevel`, `resultChanged`) from
 * these inputs exactly as it does on every write, so a value merely reflects
 * what was last computed rather than being read back literally.
 */
function rowToContainer(row: Row): container.Container {
  const typedRow = row as unknown as ContainerRow;
  const linkConfig =
    fromStoredJson<{
      link?: string;
      linkTemplate?: string;
      linkDocTemplate?: string;
      linkChangelogTemplate?: string;
      linkUpstreamTemplate?: string;
      portLabel?: string;
    }>(typedRow.link_config) ?? {};
  const tagConfig =
    fromStoredJson<{
      includeTags?: string;
      excludeTags?: string;
      transformTags?: string;
      tagFamily?: string;
      tagPinInfo?: boolean;
      tagCeiling?: string;
      tagStops?: string;
    }>(typedRow.tag_config) ?? {};
  const triggerConfig =
    fromStoredJson<{
      actionTriggerInclude?: string;
      actionTriggerExclude?: string;
      notificationTriggerInclude?: string;
      notificationTriggerExclude?: string;
      actionTriggerAuto?: string;
      triggerInclude?: string;
      triggerExclude?: string;
    }>(typedRow.trigger_config) ?? {};
  // NULL on a row written before migration 7 added the column.
  const dependencyConfig =
    fromStoredJson<{
      dependsOn?: string[];
      dependsOnSource?: 'label' | 'compose' | 'override';
      dependsOnAction?: 'update' | 'restart';
    }>(typedRow.dependency_config) ?? {};
  const errorMessage = toOptionalStoredString(typedRow.error_message);
  const groupPolicy = fromStoredJson<container.ContainerGroupPolicySnapshot>(typedRow.group_policy);
  const flat = {
    name: String(typedRow.name),
    labels: fromStoredJson<Record<string, string>>(typedRow.labels),
    displayName: String(typedRow.display_name),
    displayIcon: toOptionalStoredString(typedRow.display_icon),
    dependsOn: dependencyConfig.dependsOn,
    dependsOnSource: dependencyConfig.dependsOnSource,
    dependsOnAction: dependencyConfig.dependsOnAction,
    actionTriggerInclude: triggerConfig.actionTriggerInclude,
    actionTriggerExclude: triggerConfig.actionTriggerExclude,
    actionTriggerAuto: triggerConfig.actionTriggerAuto,
    notificationTriggerInclude: triggerConfig.notificationTriggerInclude,
    notificationTriggerExclude: triggerConfig.notificationTriggerExclude,
  };
  // NULL until an override has ever applied to the row.
  const labelOwned = readStoredLabelOwned(
    typedRow.label_owned,
    flat,
    getLabelOverrideFieldsFor({
      ...flat,
      watcher: String(typedRow.watcher),
      agent: toOptionalStoredString(typedRow.agent),
    }),
  );

  const raw: Record<string, unknown> = {
    id: String(typedRow.id),
    name: String(typedRow.name),
    displayName: String(typedRow.display_name),
    displayIcon: toOptionalStoredString(typedRow.display_icon),
    status: String(typedRow.status),
    health: toOptionalStoredString(typedRow.health),
    watcher: String(typedRow.watcher),
    agent: toOptionalStoredString(typedRow.agent),
    identityKey: String(typedRow.identity_key),
    updateDetectedAt: toOptionalStoredString(typedRow.update_detected_at),
    firstSeenAt: toOptionalStoredString(typedRow.first_seen_at),
    maturityGatePendingSince: toOptionalStoredString(typedRow.maturity_gate_pending_since),
    image: fromStoredJson(typedRow.image),
    result: fromStoredJson(typedRow.result),
    security: fromStoredJson(typedRow.security),
    updatePolicy: fromStoredJson(typedRow.update_policy),
    updatePolicyDeclarative: fromStoredJson(typedRow.update_policy_declarative),
    updatePolicyOverrides: fromStoredJson(typedRow.update_policy_overrides),
    updatePolicySources: fromStoredJson(typedRow.update_policy_sources),
    updateRollback: fromStoredJson(typedRow.update_rollback),
    details: fromStoredJson(typedRow.details),
    labels: fromStoredJson(typedRow.labels),
    sourceRepo: toOptionalStoredString(typedRow.source_repo),
    currentReleaseNotes: fromStoredJson(typedRow.current_release_notes),
    error: errorMessage === undefined ? undefined : { message: errorMessage },
    link: linkConfig.link,
    linkTemplate: linkConfig.linkTemplate,
    linkDocTemplate: linkConfig.linkDocTemplate,
    linkChangelogTemplate: linkConfig.linkChangelogTemplate,
    linkUpstreamTemplate: linkConfig.linkUpstreamTemplate,
    portLabel: linkConfig.portLabel,
    includeTags: tagConfig.includeTags,
    excludeTags: tagConfig.excludeTags,
    transformTags: tagConfig.transformTags,
    tagFamily: tagConfig.tagFamily,
    tagPinInfo: tagConfig.tagPinInfo,
    tagCeiling: tagConfig.tagCeiling,
    tagStops: tagConfig.tagStops,
    actionTriggerInclude: triggerConfig.actionTriggerInclude,
    actionTriggerExclude: triggerConfig.actionTriggerExclude,
    notificationTriggerInclude: triggerConfig.notificationTriggerInclude,
    notificationTriggerExclude: triggerConfig.notificationTriggerExclude,
    actionTriggerAuto: triggerConfig.actionTriggerAuto,
    triggerInclude: triggerConfig.triggerInclude,
    triggerExclude: triggerConfig.triggerExclude,
    dependsOn: dependencyConfig.dependsOn,
    dependsOnSource:
      labelOwned?.sources.dependsOn === 'override' ? 'override' : dependencyConfig.dependsOnSource,
    dependsOnAction: dependencyConfig.dependsOnAction,
    // Only present when a policy applied, so a record no policy reaches reads back with
    // exactly the keys it had before group policies existed.
    ...(groupPolicy === undefined ? {} : { groupPolicy }),
    ...(labelOwned === undefined ? {} : { labelOwned }),
  };

  return validateContainer(raw);
}

/**
 * Create container collections.
 * @param database
 */
export function createCollections(database: Database) {
  db = database;
  parsedContainerRowCache = new Map();
  invalidateContainersCache();
}

/**
 * Build the full parameter row for an imported legacy container document
 * (roadmap 7-STORE slice 8's importer, `store/db/importers/containers.ts`).
 * Runs the same `validateContainer()` every write already runs, so an import
 * produces exactly the row a fresh `insertContainer()` of the same document
 * would, including every derived field. Returns undefined for a document
 * that fails validation (missing a field the current schema requires) rather
 * than guessing at a default, matching every other importer's
 * skip-rather-than-guess convention.
 */
export function buildImportedContainerRow(rawContainer: unknown): ContainerRow | undefined {
  try {
    const validated = validateContainer(rawContainer);
    return containerToRow(validated, getSecurityStateHash(validated.security));
  } catch {
    // A document that fails validation is skipped, not imported.
  }
  return undefined;
}

/** Insert one row built by `buildImportedContainerRow` into `database`. */
export function insertImportedContainerRow(database: Database, row: ContainerRow): void {
  database.prepare(CONTAINER_INSERT_SQL).run(...CONTAINER_COLUMNS.map((column) => row[column]));
}

/**
 * Normalize the four category-scoped trigger label fields (#494), plus the
 * action-only `actionTriggerAuto` field. Applied on every insert/update so
 * incoming agent snapshots are repaired too, not only rows touched by
 * store/migrate.ts's startup migration. Never overwrites an already-populated
 * scoped field, and never touches the mirror itself.
 *
 * Resolved per direction. When the labels carry any trigger label for that
 * direction, the scoped values win and the deprecated
 * triggerInclude/triggerExclude mirror is NOT consulted — falling back to it
 * would re-collapse a lone `dd.action.include` onto the notification field and
 * undo the category scoping. The mirror is only a fallback for a container
 * whose labels say nothing about that direction: a pre-1.6 stored row, or an
 * old-agent snapshot carrying the mirror but no labels.
 */
function normalizeContainerTriggerLabelFields<T extends Partial<container.Container>>(
  containerToNormalize: T,
): T {
  const { labels } = containerToNormalize;
  const include = labels ? resolveTriggerLabelValuesPure(labels, 'include') : {};
  const exclude = labels ? resolveTriggerLabelValuesPure(labels, 'exclude') : {};

  if (include.mirror !== undefined) {
    containerToNormalize.actionTriggerInclude ??= include.action;
    containerToNormalize.notificationTriggerInclude ??= include.notification;
  } else {
    containerToNormalize.actionTriggerInclude ??= containerToNormalize.triggerInclude;
    containerToNormalize.notificationTriggerInclude ??= containerToNormalize.triggerInclude;
  }

  if (exclude.mirror !== undefined) {
    containerToNormalize.actionTriggerExclude ??= exclude.action;
    containerToNormalize.notificationTriggerExclude ??= exclude.notification;
  } else {
    containerToNormalize.actionTriggerExclude ??= containerToNormalize.triggerExclude;
    containerToNormalize.notificationTriggerExclude ??= containerToNormalize.triggerExclude;
  }

  // dd.action.auto has no mirror to fall back to (it was never conflated with
  // a category-agnostic label), so this is a plain label-presence repair: an
  // incoming snapshot that carries labels but not the derived field yet
  // (e.g. an older agent) gets it filled in from the label directly.
  if (labels) {
    containerToNormalize.actionTriggerAuto ??= labels[ddActionAuto];
  }

  return containerToNormalize;
}

/**
 * #496: stash a soon-to-be-deleted container's updatePolicy under `cacheKey` so the
 * record that takes its place (which arrives via insertContainer, the one write path
 * that cannot merge from a predecessor) can inherit it. Which key that is depends on
 * what the caller expects to change — see the two wrappers below.
 */
function stashUpdatePolicyUnderKey(
  containerRaw,
  cacheKey: string | undefined,
  excludedContainerId?: string,
) {
  const updatePolicyOverrides = getUpdatePolicyOverrides(containerRaw);
  if (Object.keys(updatePolicyOverrides).length === 0) {
    return;
  }
  // Stryker disable next-line OptionalChaining: callers hand in the stored, validated document, which is never undefined
  if (isRollbackContainerName(containerRaw?.name)) {
    return;
  }
  // Stryker disable next-line ConditionalExpression,BlockStatement: unreachable, see the istanbul note below
  /* istanbul ignore next -- unreachable: deleteContainer validates the stored document before
     calling this, and the schema rejects an empty id, watcher or name, so a key always derives. */
  if (cacheKey === undefined) {
    return;
  }
  updatePolicyRetentionCache.delete(cacheKey);
  const entry: UpdatePolicyRetentionCacheEntry = {
    updatePolicyOverrides,
    expiresAt: Date.now() + UPDATE_POLICY_RETENTION_CACHE_TTL_MS,
    // Already canonical: a rollback-renamed record returned above.
    containerName: containerRaw.name,
    ...(excludedContainerId === undefined ? {} : { excludedContainerId }),
  };
  updatePolicyRetentionCache.set(cacheKey, entry);
  // #565: write-through to the durable store so this stash survives the
  // cross-process recreation that IS drydock's own self-update (recreate
  // action -> SIGTERM -> shutdown()'s store.save() -> new process ->
  // rehydrateUpdatePolicyRetentionCacheFromStore()) — the same failure mode
  // #556 already fixed for the lifecycle/clock cache.
  updatePolicyRetentionCacheStore.upsertRecord({
    cacheKey,
    updatePolicyOverrides: entry.updatePolicyOverrides,
    expiresAt: entry.expiresAt,
    containerName: entry.containerName,
  });
  if (updatePolicyRetentionCache.size > UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES) {
    const nowMs = Date.now();
    for (const [expiredKey, expiredEntry] of updatePolicyRetentionCache.entries()) {
      if (expiredEntry.expiresAt <= nowMs) {
        updatePolicyRetentionCache.delete(expiredKey);
        updatePolicyRetentionCacheStore.deleteRecord(expiredKey);
      }
    }
  }
  while (updatePolicyRetentionCache.size > UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES) {
    const oldestKey = updatePolicyRetentionCache.keys().next().value;
    // Stryker disable next-line ConditionalExpression,BlockStatement: unreachable, the loop only runs while the cache holds more than its (positive) cap, so a first key exists
    /* istanbul ignore next */
    if (oldestKey === undefined) {
      break;
    }
    updatePolicyRetentionCache.delete(oldestKey);
    updatePolicyRetentionCacheStore.deleteRecord(oldestKey);
  }
}

/**
 * #496: a recreate. The replacement keeps agent, watcher and name and arrives under a
 * fresh Docker id, so the identity key is what carries the policy across.
 */
function stashUpdatePolicyForReplacement(containerRaw, excludedContainerId?: string) {
  stashUpdatePolicyUnderKey(
    containerRaw,
    deriveContainerIdentityKey(containerRaw),
    excludedContainerId,
  );
}

/**
 * DR-112: an identity change. The physical container is untouched, so it comes back
 * under the same Docker id but a different identity: the controller's local watcher
 * hands it to an agent that now watches the same daemon, or the watcher under it is
 * renamed. The identity key changes with the container and can never match, so the
 * Docker id is what carries the policy across.
 */
function stashUpdatePolicyForIdentityChange(containerRaw) {
  stashUpdatePolicyUnderKey(containerRaw, deriveContainerIdRetentionKey(containerRaw));
}

/**
 * #565: a present-but-empty updatePolicyOverrides layer is watcher/agent normalization, not
 * controller intent, and must never replace stored overrides. Only a non-empty layer — or an
 * empty one from an explicitly authoritative caller (the update-policy PATCH handler clearing
 * the last override) — carries intent.
 */
function isAuthoritativeOverrideLayer(overrides, authoritativeEmptyOverrides = false) {
  return authoritativeEmptyOverrides || Object.keys(overrides ?? {}).length > 0;
}

/**
 * Take the retained entry stashed under `cacheKey`, if any. The entry is consumed
 * either way, so a stale policy can never attach to a later, unrelated container.
 *
 * The removal itself is pushed onto `consumed` rather than done here, so the caller can
 * run it only once the container being inserted has validated.
 */
function takeRetainedUpdatePolicyEntry(cacheKey: string | undefined, consumed: Array<() => void>) {
  // Stryker disable next-line ConditionalExpression,BlockStatement: the cache never holds an undefined key, so the lookup below returns undefined for it anyway; the guard only satisfies the Map key type
  if (cacheKey === undefined) {
    return undefined;
  }
  const entry = updatePolicyRetentionCache.get(cacheKey);
  if (!entry) {
    return undefined;
  }
  consumed.push(() => {
    updatePolicyRetentionCache.delete(cacheKey);
    updatePolicyRetentionCacheStore.deleteRecord(cacheKey);
  });
  return entry;
}

/**
 * The update-policy layers of a stored record: as much of it as
 * `getUpdatePolicyOverrides` reads, and all a sibling lookup hands back.
 */
type IdentitySibling = Pick<
  container.Container,
  'updatePolicy' | 'updatePolicyDeclarative' | 'updatePolicyOverrides'
>;

type IdentitySiblingCandidateRow = Pick<
  ContainerRow,
  | 'id'
  | 'name'
  | 'watcher'
  | 'agent'
  | 'labels'
  | 'update_policy'
  | 'update_policy_declarative'
  | 'update_policy_overrides'
>;

/**
 * #1280: find the stored records that are the same container as `candidate` under a
 * different Docker id: same agent, watcher and name, and the same identity key the
 * retention stash uses. Names are compared in canonical form, so a predecessor whose
 * stored name was overwritten with Drydock's own `-old-<timestamp>` rollback rename
 * (an older agent's snapshot can still deliver that) is recognised too.
 *
 * The explicit name comparison is not redundant with the identity key: for a compose
 * service that key is `project/service`, which every replica shares, and a policy set
 * on one replica must not spread to the others. Docker never lets two live containers
 * on one daemon hold the same name, so a same-name record under another id can only be
 * the container this one replaces (or is replaced by).
 *
 * `matchAnyName` drops the name comparison and keeps only the identity-key one, which
 * finds every record that shares the identity, replicas of a compose service included.
 *
 * The stored `identity_key` column is not the thing compared: it is derived from the
 * stored name, so a rollback-renamed predecessor carries a key that no longer matches.
 * Each candidate row's key is re-derived here from its canonical name instead.
 */
function findIdentitySiblings(candidate, matchAnyName = false): IdentitySibling[] {
  const canonicalName = getCanonicalContainerName(candidate.name);
  const identityKey = deriveContainerIdentityKey({ ...candidate, name: canonicalName });
  if (identityKey === undefined) {
    return [];
  }
  const siblings: IdentitySibling[] = [];
  const rows = db
    .prepare(CONTAINER_SELECT_IDENTITY_SIBLING_CANDIDATES_SQL)
    .all(
      candidate.watcher,
      typeof candidate.agent === 'string' ? candidate.agent : '',
    ) as unknown as IdentitySiblingCandidateRow[];
  for (const row of rows) {
    const storedName = getCanonicalContainerName(String(row.name));
    if (String(row.id) === candidate.id || !(matchAnyName || storedName === canonicalName)) {
      continue;
    }
    const storedIdentityKey = deriveContainerIdentityKey({
      name: storedName,
      watcher: String(row.watcher),
      agent: toOptionalStoredString(row.agent),
      labels: fromStoredJson(row.labels),
    } as container.Container);
    if (storedIdentityKey === identityKey) {
      siblings.push({
        updatePolicy: fromStoredJson(row.update_policy),
        updatePolicyDeclarative: fromStoredJson(row.update_policy_declarative),
        updatePolicyOverrides: fromStoredJson(row.update_policy_overrides),
      });
    }
  }
  return siblings;
}

function isAgentOwnedContainer(candidate): boolean {
  return typeof candidate.agent === 'string' && candidate.agent !== '';
}

/**
 * #1280: the update-policy overrides of a still-stored predecessor of `incoming`.
 *
 * An agent reports a recreate as two independent events, dd:container-removed for the
 * old id and dd:container-added for the new one, and nothing orders them. When the add
 * wins, the predecessor has not been deleted yet, so nothing is stashed and the
 * retention cache misses; its record is still here to read the policy from instead.
 * Limited to agent-owned containers because the controller's own watcher always deletes
 * the stale record before it inserts the replacement.
 */
function getLivePredecessorUpdatePolicyOverrides(
  incoming,
): container.ContainerUpdatePolicy | undefined {
  if (!isAgentOwnedContainer(incoming)) {
    return undefined;
  }
  for (const sibling of findIdentitySiblings(incoming)) {
    const overrides = getUpdatePolicyOverrides(sibling as container.Container);
    if (Object.keys(overrides).length > 0) {
      return overrides;
    }
  }
  return undefined;
}

/**
 * #1280: take the entry retained under `incoming`'s identity key, if it is this
 * container's to take.
 *
 * Replicas of one compose service share the identity key (`compose:project/service`),
 * so after a compose down/up the entry one replica stashed is equally reachable from
 * every other. An agent-owned insert therefore takes only an entry recorded under its
 * own name and leaves another replica's entry where it is, for that replica to take.
 *
 * An entry stashed before names were recorded cannot be attributed. Under a compose key
 * it is consumed and discarded: applying it could hand one replica's policy to another,
 * while dropping it only loses a policy that was in flight across the upgrade. Under a
 * plain identity key the key itself names the container, so it is taken as before.
 *
 * Controller-local inserts keep the name-agnostic match, which is what carries a policy
 * across a compose service redeployed under a new container name.
 */
function takeIdentityRetainedUpdatePolicyEntry(incoming, consumed: Array<() => void>) {
  const cacheKey = deriveContainerIdentityKey(incoming);
  // Stryker disable next-line ConditionalExpression: the cache never holds an undefined key, so `get(undefined)` yields the same undefined; the check only satisfies the Map key type
  const entry = cacheKey === undefined ? undefined : updatePolicyRetentionCache.get(cacheKey);
  if (!entry) {
    return undefined;
  }
  if (
    // Stryker disable next-line ConditionalExpression: with no excluded id the comparison needs `incoming.id` to be undefined too, and an id-less container fails validateContainer before any consumed entry is applied, so the outcome is unobservable
    entry.excludedContainerId !== undefined &&
    entry.excludedContainerId === incoming.id
  ) {
    return undefined;
  }
  if (isAgentOwnedContainer(incoming)) {
    if (entry.containerName !== undefined && entry.containerName !== incoming.name) {
      return undefined;
    }
    if (entry.containerName === undefined && getComposeProjectService(incoming) !== undefined) {
      takeRetainedUpdatePolicyEntry(cacheKey, consumed);
      return undefined;
    }
  }
  return takeRetainedUpdatePolicyEntry(cacheKey, consumed);
}

/**
 * Take every entry retained for `incoming` and return the overrides of the one stashed
 * last, ignoring expired ones.
 *
 * Both keys are taken: an agent prune stashes under both, and a hit on one must not leave
 * the other behind to resurrect a since-cleared policy later. The only entry left in
 * place is one another compose replica stashed (see takeIdentityRetainedUpdatePolicyEntry).
 *
 * Neither key is the better match in general. After an agent -> controller -> agent move
 * the identity entry is the one the first move left behind, and the id entry carries the
 * policy as the controller last held it. So the later stash wins, and an expired entry
 * never shadows a live one. Stash order is the Map's insertion order: a stash deletes
 * then sets its key, and rehydrate inserts in `refresh_order`, so the later position is
 * the later stash. `expiresAt` is no proxy for it, because the TTL is configurable
 * (DD_UPDATE_POLICY_RETENTION_CACHE_TTL_MS) and may differ between two stashes across a
 * restart.
 */
function takeUnexpiredRetainedUpdatePolicyOverrides(
  incoming,
  consumed: Array<() => void>,
): container.ContainerUpdatePolicy | undefined {
  const nowMs = Date.now();
  const identityKey = deriveContainerIdentityKey(incoming);
  const idKey = deriveContainerIdRetentionKey(incoming);
  const keys = [...updatePolicyRetentionCache.keys()];
  // An undefined key never has an entry (the take helpers return undefined for it), so its position is never read.
  const positionOf = (key: string | undefined) => keys.indexOf(key as string);
  const [candidate] = [
    {
      entry: takeIdentityRetainedUpdatePolicyEntry(incoming, consumed),
      position: positionOf(identityKey),
    },
    { entry: takeRetainedUpdatePolicyEntry(idKey, consumed), position: positionOf(idKey) },
  ]
    .filter(({ entry }) => entry !== undefined && entry.expiresAt > nowMs)
    .sort((first, second) => second.position - first.position);
  // Stryker disable next-line OptionalChaining: the filter above only keeps candidates whose entry is defined
  return candidate?.entry?.updatePolicyOverrides;
}

/**
 * #496: restore a retained updatePolicy onto the record replacing a deleted one.
 *
 * The identity key carries a recreate: it names one container under one watcher on one
 * agent, and survives the new Docker id. The Docker id carries the DR-112 hand-off the
 * identity key cannot see, where the id survives and the identity does not. An
 * agent-reported removal that cannot tell which of the two is happening stashes under
 * both, and an insert that finds both takes the later stash (see
 * takeUnexpiredRetainedUpdatePolicyOverrides).
 *
 * #1280: when neither is stashed, the predecessor may simply not have been deleted yet
 * (see getLivePredecessorUpdatePolicyOverrides).
 */
function restoreRetainedUpdatePolicy(container, consumed: Array<() => void>) {
  const retainedOverrides =
    takeUnexpiredRetainedUpdatePolicyOverrides(container, consumed) ??
    getLivePredecessorUpdatePolicyOverrides(container);
  if (!retainedOverrides) {
    return;
  }
  // A non-empty incoming controller layer is authoritative and must not be replaced; an empty
  // one must not discard the retained overrides from the container being replaced.
  if (isAuthoritativeOverrideLayer(container.updatePolicyOverrides)) {
    return;
  }
  if (container.updatePolicyDeclarative !== undefined) {
    applyUpdatePolicyOverrides(container, retainedOverrides);
  } else if (!Object.hasOwn(container, 'updatePolicy')) {
    container.updatePolicy = structuredClone(retainedOverrides);
  }
}

/** Whether a record carries any trace of a group layer: a snapshot or a `group` source. */
function hasGroupPolicyLayer(
  record: Partial<Pick<container.Container, 'groupPolicy' | 'updatePolicySources'>> | undefined,
): boolean {
  return (
    record?.groupPolicy !== undefined ||
    Object.values(record?.updatePolicySources ?? {}).includes('group')
  );
}

/**
 * Spec 7.3: the one place the group update-policy layer is applied. Every write path runs
 * this immediately before `validateContainer`, so `updateAvailable`, the stored
 * `update_available` and `maturityGatePendingSince` all see the final policy.
 *
 * The group comes from the record's own current labels and the policy from the group
 * policy store, never from an incoming `groupPolicy` or a provisionally resolved
 * `updatePolicy`, so a stale or forged snapshot cannot survive a write and a recreated
 * container never inherits its predecessor's group. Overrides stay container-owned
 * (`getUpdatePolicyOverrides`) and the group layer is never written into them.
 *
 * When no policy applies and neither the record nor its stored predecessor carries a group
 * layer, this returns `containerToFinalize` itself, untouched: with zero policies every
 * write is exactly what it was before group policies existed. Otherwise it returns a copy
 * re-resolved with the current layer, or with none, which is how a container leaves a
 * group or outlives a deleted policy.
 * @param containerToFinalize the merged record about to be validated and written
 * @param containerStored the stored record it replaces, if any
 */
function finalizeGroupPolicyLayer(containerToFinalize, containerStored?: container.Container) {
  const group = getContainerGroup(containerToFinalize);
  const policy = group === null ? undefined : groupPolicyStore.getGroupPolicyForGroup(group);
  if (
    policy === undefined &&
    !hasGroupPolicyLayer(containerToFinalize) &&
    !hasGroupPolicyLayer(containerStored)
  ) {
    return containerToFinalize;
  }
  return applyGroupUpdatePolicyLayer(
    { ...containerToFinalize },
    policy === undefined ? undefined : toContainerGroupPolicySnapshot(policy),
  );
}

/**
 * How a write treats the label-owned fields it carries (spec 7.5).
 *
 * An unmarked write never changes the declared layer: its in-scope flat values are a copy
 * of whatever effective value its caller last read, which may be an override, so taking
 * them as declared could turn an old override into the container's label. Only a write
 * marked `declared` reports what the owning watcher saw.
 */
interface LabelOwnedWrite {
  /** The write reports declared values: labels, Compose and watcher config. */
  declared?: boolean;
  /** A patch write: the keys the caller named. Absent for an insert or a whole-record write. */
  patchKeys?: readonly string[];
}

export interface LabelOwnedWriteOptions {
  labelOwned?: 'declared';
}

function getLabelOverrideFieldsFor(
  record: Pick<container.Container, 'name' | 'watcher' | 'agent' | 'labels'>,
) {
  const scope = labelOverrideStore.deriveLabelOverrideScope(record);
  // Stryker disable next-line ConditionalExpression: unreachable, see the istanbul note below
  /* istanbul ignore next -- unreachable: every record here has passed validateContainer,
     which requires a non-empty watcher and name, so a scope always derives. */
  return scope === undefined ? undefined : labelOverrideStore.getLabelOverrideFields(scope.key);
}

function toDeclaredDependencySource(source: unknown): 'label' | 'compose' | undefined {
  return source === 'label' || source === 'compose' ? source : undefined;
}

/**
 * Spec 7.5: the one place the label-owned layer is applied. Every write path runs this on
 * the validated, trigger-normalized record, so the flat fields every consumer reads hold
 * the effective values and `labelOwned` holds the declared layer behind them.
 *
 * A record whose scope has no override and that never had one is left exactly as it is, so
 * with zero overrides every write is what it was before this layer existed. `stored` is the
 * row being replaced; it is absent for an insert, where an incoming `labelOwned` is an
 * internal round trip and is honored.
 */
function applyLabelOwnedLayer(
  next: container.Container,
  stored: container.Container | undefined,
  write: LabelOwnedWrite = {},
): void {
  const overrides = getLabelOverrideFieldsFor(next);
  const priorState: LabelOwnedState | undefined =
    stored === undefined ? next.labelOwned : stored.labelOwned;
  if (priorState === undefined && overrides === undefined) {
    delete next.labelOwned;
    return;
  }

  const storedDependencySource = toDeclaredDependencySource(priorState?.declaredSources.dependsOn);
  const flatDependencySource = toDeclaredDependencySource(next.dependsOnSource);
  let declared: LabelOwnedDeclared;
  let dependencySource: 'label' | 'compose' | undefined;
  if (priorState === undefined) {
    // First write of a row with no state: its flat values are still pristine.
    declared = captureDeclaredFromFlat(next);
    dependencySource = flatDependencySource;
  } else if (stored === undefined || write.declared !== true) {
    declared = priorState.declared;
    dependencySource = storedDependencySource;
  } else if (write.patchKeys === undefined) {
    declared = captureDeclaredFromFlat(next);
    dependencySource = flatDependencySource;
  } else {
    const patched = new Set(write.patchKeys);
    const patchedDeclared = { ...priorState.declared } as Record<string, unknown>;
    for (const { field } of LABEL_OWNED_FIELDS) {
      if (patched.has(field)) {
        const value = next[field];
        if (value === undefined) {
          delete patchedDeclared[field];
        } else {
          patchedDeclared[field] = structuredClone(value);
        }
      }
    }
    declared = patchedDeclared as LabelOwnedDeclared;
    dependencySource = patched.has('dependsOnSource')
      ? flatDependencySource
      : storedDependencySource;
  }

  const state = buildLabelOwnedState(
    declared,
    inferDeclaredSources(declared, next, dependencySource),
    overrides,
  );
  applyLabelOwnedState(next, state, overrides);
}

export function retainUpdateRollback(
  removed: { id?: string; watcher: string; name: string; agent?: string },
  updateRollback: container.ContainerUpdateRollbackState,
): void {
  const cacheKey = container.getContainerIdentityKey(removed);
  if (cacheKey === undefined) {
    return;
  }
  retainedUpdateRollbacks.delete(cacheKey);
  retainedUpdateRollbacks.set(cacheKey, {
    updateRollback,
    removedContainerId: removed.id,
    expiresAt: Date.now() + UPDATE_POLICY_RETENTION_CACHE_TTL_MS,
  });
  while (retainedUpdateRollbacks.size > UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES) {
    retainedUpdateRollbacks.delete(retainedUpdateRollbacks.keys().next().value as string);
  }
}

/** Drop the record held for a replacement, once a good update has superseded it. */
export function discardUpdateRollback(removed: {
  watcher: string;
  name: string;
  agent?: string;
}): void {
  retainedUpdateRollbacks.delete(container.getContainerIdentityKey(removed) as string);
}

function restoreRetainedUpdateRollback(
  incoming: container.Container,
  consumed: Array<() => void>,
): void {
  const cacheKey = container.getContainerIdentityKey(incoming);
  const entry = cacheKey === undefined ? undefined : retainedUpdateRollbacks.get(cacheKey);
  if (!entry || entry.removedContainerId === incoming.id) {
    return;
  }
  consumed.push(() => retainedUpdateRollbacks.delete(cacheKey as string));
  if (entry.expiresAt > Date.now()) {
    incoming.updateRollback ??= entry.updateRollback;
  }
}

/**
 * Insert new Container.
 * @param container
 */
export function insertContainer(container, context?: ContainerLifecycleEventContext) {
  // The retained update policy, the cached security state and the lifecycle stash are read
  // now but only dropped once the container validates, so a rejected insert leaves all three
  // for the next attempt.
  const consumeCaches: Array<() => void> = [];
  restoreRetainedUpdatePolicy(container, consumeCaches);
  restoreRetainedUpdateRollback(container, consumeCaches);
  // #386: skip the security-state cache entirely for remote-agent containers;
  // the cache is only written by the controller's local Docker trigger and is
  // meaningless (and cross-contaminating) for containers owned by an agent.
  const isLocalContainer = !(typeof container.agent === 'string' && container.agent !== '');
  if (isLocalContainer) {
    const cachedSecurity = getCachedSecurityState(container.watcher, container.name);
    if (cachedSecurity && !container.security) {
      container.security = cachedSecurity;
      consumeCaches.push(() => clearCachedSecurityState(container.watcher, container.name));
    }
    const lifecycleCacheKey = deriveContainerIdentityKey(container);
    const lifecycleEntry = lifecycleCacheKey
      ? updateLifecycleCache.get(lifecycleCacheKey)
      : undefined;
    const dropLifecycleEntry = () => {
      updateLifecycleCache.delete(lifecycleCacheKey);
      updateLifecycleCacheStore.deleteRecord(lifecycleCacheKey);
    };
    if (lifecycleEntry) {
      if (lifecycleEntry.expiresAt <= Date.now()) {
        updateLifecycleCache.delete(lifecycleCacheKey);
        updateLifecycleCacheStore.deleteRecord(lifecycleCacheKey);
      } else if (getResultSignature(container) === lifecycleEntry.resultSignature) {
        if (hasRawUpdate(container)) {
          if (
            !(
              typeof container.updateDetectedAt === 'string' &&
              container.updateDetectedAt.length > 0
            )
          ) {
            container.updateDetectedAt = lifecycleEntry.updateDetectedAt;
          }
          if (
            lifecycleEntry.firstSeenAt !== undefined &&
            !(typeof container.firstSeenAt === 'string' && container.firstSeenAt.length > 0)
          ) {
            container.firstSeenAt = lifecycleEntry.firstSeenAt;
          }
          if (
            lifecycleEntry.maturityGatePendingSince !== undefined &&
            !(
              typeof container.maturityGatePendingSince === 'string' &&
              container.maturityGatePendingSince.length > 0
            )
          ) {
            container.maturityGatePendingSince = lifecycleEntry.maturityGatePendingSince;
          }
        }
        consumeCaches.push(dropLifecycleEntry);
      } else {
        consumeCaches.push(dropLifecycleEntry);
      }
    }
  }
  const containerToSave = validateContainer(finalizeGroupPolicyLayer(container));
  for (const consume of consumeCaches) {
    consume();
  }
  const healthFailingStreak = takeHealthFailingStreak(containerToSave);
  normalizeContainerTriggerLabelFields(containerToSave);
  applyLabelOwnedLayer(containerToSave, undefined);
  containerToSave.updateDetectedAt = getUpdateDetectedAt(undefined, containerToSave);
  containerToSave.firstSeenAt = getFirstSeenAt(undefined, containerToSave);
  stampUpdateCandidatesFirstSeen(undefined, containerToSave);
  containerToSave.maturityGatePendingSince = getMaturityGatePendingSince(
    undefined,
    containerToSave,
  );
  const securityHash = storeContainerSecurityStateHash(containerToSave);
  insertContainerRow(containerToSave, securityHash);
  invalidateContainersCacheForMutation(undefined, containerToSave);
  emitHealthStatusChangeIfChanged(undefined, containerToSave, healthFailingStreak);
  if (!isRollbackContainerName(containerToSave.name)) {
    const containerAddedEventPayload: ContainerLifecycleEventPayload = redactContainerRuntimeEnv({
      ...containerToSave,
    });
    emitContainerAdded(containerAddedEventPayload, ...(context ? [context] : []));
  }
  // Stryker disable next-line ConditionalExpression,EqualityOperator: pure fast path, removeSupersededPredecessorRows iterates the same map and does nothing when it is empty
  if (supersededPredecessors.size > 0) {
    removeSupersededPredecessorRows(containerToSave.id);
  }
  return containerToSave;
}

/**
 * Update existing container.
 * @param container
 */
export function updateContainer(
  container,
  options: { authoritativeEmptyOverrides?: boolean } & LabelOwnedWriteOptions = {},
) {
  const hasUpdatePolicy = Object.hasOwn(container, 'updatePolicy');
  const hasUpdatePolicyDeclarative = Object.hasOwn(container, 'updatePolicyDeclarative');
  // #565: an incoming override layer only participates in the merge when it carries controller
  // intent (see isAuthoritativeOverrideLayer); the PATCH handler signals a deliberate clear via
  // options.authoritativeEmptyOverrides.
  const hasUpdatePolicyOverrides =
    Object.hasOwn(container, 'updatePolicyOverrides') &&
    isAuthoritativeOverrideLayer(
      container.updatePolicyOverrides,
      options.authoritativeEmptyOverrides === true,
    );
  const hasUpdateRollback = Object.hasOwn(container, 'updateRollback');
  const hasSecurity = Object.hasOwn(container, 'security');
  const hasDetails = Object.hasOwn(container, 'details');
  const containerCurrentRow = db.prepare(CONTAINER_SELECT_BY_ID_SQL).get(container.id);
  const containerCurrent = containerCurrentRow ? rowToContainer(containerCurrentRow) : undefined;
  // A rollback cleared by a later update must not come back on the next recreate.
  if (containerCurrent?.updateRollback && hasUpdateRollback && !container.updateRollback) {
    retainedUpdateRollbacks.delete(toContainerFreshStateKey(containerCurrent) as string);
  }
  const containerMerged = {
    ...container,
    updatePolicy: hasUpdatePolicy ? container.updatePolicy : containerCurrent?.updatePolicy,
    updatePolicyDeclarative: hasUpdatePolicyDeclarative
      ? container.updatePolicyDeclarative
      : containerCurrent?.updatePolicyDeclarative,
    updatePolicyOverrides: hasUpdatePolicyOverrides
      ? container.updatePolicyOverrides
      : containerCurrent?.updatePolicyOverrides,
    updatePolicySources:
      hasUpdatePolicy || hasUpdatePolicyDeclarative || hasUpdatePolicyOverrides
        ? container.updatePolicySources
        : containerCurrent?.updatePolicySources,
    updateRollback: hasUpdateRollback ? container.updateRollback : containerCurrent?.updateRollback,
    security: hasSecurity ? container.security : containerCurrent?.security,
    // Incoming details may be API-classified (carrying `sensitive`) or raw from the
    // watcher. Either way the stored copy is the redacted one (#1523).
    details: hasDetails
      ? redactRuntimeDetailsForStorage(container.details)
      : containerCurrent?.details,
  };
  if (hasUpdatePolicyDeclarative && containerMerged.updatePolicyDeclarative) {
    const overrides = hasUpdatePolicyOverrides
      ? (containerMerged.updatePolicyOverrides ?? {})
      : containerCurrent
        ? getUpdatePolicyOverrides(containerCurrent)
        : {};
    applyDeclarativeUpdatePolicy(containerMerged, containerMerged.updatePolicyDeclarative);
    applyUpdatePolicyOverrides(containerMerged, overrides);
  } else if (hasUpdatePolicy && container.updatePolicy === undefined) {
    containerMerged.updatePolicyDeclarative = undefined;
    containerMerged.updatePolicyOverrides = undefined;
    containerMerged.updatePolicySources = undefined;
  }
  // After the declarative re-apply above, and also when only labels changed.
  const containerToReturn = validateContainer(
    finalizeGroupPolicyLayer(containerMerged, containerCurrent),
  );
  const healthFailingStreak = takeHealthFailingStreak(containerToReturn);
  normalizeContainerTriggerLabelFields(containerToReturn);
  applyLabelOwnedLayer(containerToReturn, containerCurrent, {
    declared: options.labelOwned === 'declared',
  });
  containerToReturn.updateDetectedAt = getUpdateDetectedAt(containerCurrent, containerToReturn);
  containerToReturn.firstSeenAt = getFirstSeenAt(containerCurrent, containerToReturn);
  stampUpdateCandidatesFirstSeen(containerCurrent, containerToReturn);
  containerToReturn.maturityGatePendingSince = getMaturityGatePendingSince(
    containerCurrent,
    containerToReturn,
  );
  const containerCurrentSecurityHash = getStoredContainerSecurityStateHash(containerCurrent);
  const containerNextSecurityHash =
    // Stryker disable next-line ConditionalExpression: without an incoming `security` the merged record carries the stored security, so recomputing gives the stored hash; reusing it only skips the hashing
    !hasSecurity && containerCurrent
      ? containerCurrentSecurityHash
      : storeContainerSecurityStateHash(containerToReturn);

  if (containerCurrentRow) {
    updateContainerRow(containerToReturn, containerNextSecurityHash);
  } else {
    insertContainerRow(containerToReturn, containerNextSecurityHash);
  }
  invalidateContainersCacheForMutation(containerCurrent, containerToReturn);
  const wasRollback = isRollbackContainerName(containerCurrent?.name);
  const isRollback = isRollbackContainerName(containerToReturn.name);
  const healthTransition = getHealthTransition(containerCurrent, containerToReturn);
  if (healthTransition && !isRollback) {
    // Independent of hasContainerChangedWithSecurityHashes below — a
    // health-only transition (status/name/labels/details all unchanged) may
    // be the only thing that changed, and must still notify.
    void emitContainerHealthTransition({
      containerName: containerToReturn.name,
      container: redactContainerRuntimeEnv({ ...containerToReturn }),
      // Stryker disable next-line OptionalChaining: a health transition needs a stored container to transition from
      previousHealth: containerCurrent?.health,
      health: 'unhealthy',
    });
  }
  emitHealthStatusChangeIfChanged(containerCurrent, containerToReturn, healthFailingStreak);
  if (isRollback && containerCurrent && !wasRollback) {
    // Container just transitioned into a rollback — it disappears from the
    // user-visible list, so let subscribers prune the row instead of leaving
    // it as a phantom entry next to the freshly-recreated container. Carry
    // the pre-rename payload so subscribers can match the row by its old name.
    emitContainerRemoved(redactContainerRuntimeEnv({ ...containerCurrent }));
  } else if (
    !isRollback &&
    (!containerCurrent ||
      wasRollback ||
      hasContainerChangedWithSecurityHashes(
        containerCurrent,
        containerToReturn,
        containerCurrentSecurityHash,
        containerNextSecurityHash,
      ))
  ) {
    const containerUpdatedEventPayload: ContainerLifecycleEventPayload = redactContainerRuntimeEnv({
      ...containerToReturn,
    });
    emitContainerUpdated(containerUpdatedEventPayload);
  }
  return containerToReturn;
}

/**
 * Write only the named fields (roadmap 7-STORE, slice 9; see 4.3 in
 * `spec-7-store-sqlite.md`).
 *
 * `updateContainer` above takes a whole record from the caller and merges it
 * onto the stored row, which is exactly the bug: the caller's copy of every
 * field it did not intend to touch is whatever it read at some earlier
 * point, and a second writer's change to one of those fields lands in the
 * gap between that read and this write, then gets silently reverted. This
 * function does not have that gap, because the fields it writes are limited
 * to `patch`'s own keys — every other field is inherited from the row this
 * same call just read, not from anything the caller was holding onto.
 *
 * The whole read-merge-write sequence runs inside one `BEGIN IMMEDIATE`
 * transaction (the driver's default), so the derived fields below
 * (`updateDetectedAt`/`firstSeenAt`/`maturityGatePendingSince`, the security
 * hash, and the changed-detection that decides whether to emit
 * `containerUpdated`) are always computed from a single consistent snapshot
 * of current-row-plus-patch.
 *
 * Returns `undefined` when `id` does not name a stored container: there is
 * no record to patch, and (unlike `updateContainer`) this function never
 * falls back to an insert — every patch caller already knows the row exists.
 * @param id
 * @param patch
 */
export function updateContainerFields(
  id: string,
  patch: Omit<Partial<container.Container>, 'id'>,
  context?: ContainerLifecycleEventContext,
  options: LabelOwnedWriteOptions = {},
): container.Container | undefined {
  if (!db) {
    return undefined;
  }
  const database = db;

  return database.transaction((): container.Container | undefined => {
    const containerCurrentRow = database.prepare(CONTAINER_SELECT_BY_ID_SQL).get(id);
    if (!containerCurrentRow) {
      return undefined;
    }
    const containerCurrent = rowToContainer(containerCurrentRow);
    // A stray `id` on `patch` at runtime (the type above rules it out at
    // compile time, but callers can still hand in an untyped object) must
    // never win the merge below — this row was looked up by `id`, and
    // `updateContainerRow` writes it into `WHERE id = ?`, so a merged `id`
    // that drifted from the lookup key would write a different row or emit
    // an update under an id nothing here actually wrote.
    const containerMerged = { ...containerCurrent, ...patch, id: containerCurrent.id };
    const containerToReturn = validateContainer(
      finalizeGroupPolicyLayer(containerMerged, containerCurrent),
    );
    const healthFailingStreak = takeHealthFailingStreak(containerToReturn);
    normalizeContainerTriggerLabelFields(containerToReturn);
    applyLabelOwnedLayer(containerToReturn, containerCurrent, {
      declared: options.labelOwned === 'declared',
      patchKeys: Object.keys(patch),
    });
    containerToReturn.updateDetectedAt = getUpdateDetectedAt(containerCurrent, containerToReturn);
    containerToReturn.firstSeenAt = getFirstSeenAt(containerCurrent, containerToReturn);
    stampUpdateCandidatesFirstSeen(containerCurrent, containerToReturn);
    containerToReturn.maturityGatePendingSince = getMaturityGatePendingSince(
      containerCurrent,
      containerToReturn,
    );
    const containerCurrentSecurityHash = getStoredContainerSecurityStateHash(containerCurrent);
    const containerNextSecurityHash = Object.hasOwn(patch, 'security')
      ? storeContainerSecurityStateHash(containerToReturn)
      : containerCurrentSecurityHash;

    updateContainerRow(containerToReturn, containerNextSecurityHash);
    invalidateContainersCacheForMutation(containerCurrent, containerToReturn);

    const wasRollback = isRollbackContainerName(containerCurrent.name);
    const isRollback = isRollbackContainerName(containerToReturn.name);
    const healthTransition = getHealthTransition(containerCurrent, containerToReturn);
    if (healthTransition && !isRollback) {
      // Independent of hasContainerChangedWithSecurityHashes below — a
      // health-only transition may be the only thing that changed, and must
      // still notify. Mirrors updateContainer's health-transition handling.
      void emitContainerHealthTransition({
        containerName: containerToReturn.name,
        container: redactContainerRuntimeEnv({ ...containerToReturn }),
        previousHealth: containerCurrent.health,
        health: 'unhealthy',
      });
    }
    emitHealthStatusChangeIfChanged(containerCurrent, containerToReturn, healthFailingStreak);
    if (isRollback && !wasRollback) {
      emitContainerRemoved(
        redactContainerRuntimeEnv({ ...containerCurrent }),
        ...(context ? [context] : []),
      );
    } else if (
      !isRollback &&
      (wasRollback ||
        hasContainerChangedWithSecurityHashes(
          containerCurrent,
          containerToReturn,
          containerCurrentSecurityHash,
          containerNextSecurityHash,
        ))
    ) {
      const containerUpdatedEventPayload: ContainerLifecycleEventPayload =
        redactContainerRuntimeEnv({ ...containerToReturn });
      emitContainerUpdated(containerUpdatedEventPayload, ...(context ? [context] : []));
    }

    return containerToReturn;
  });
}

/**
 * Parsed-and-validated containers by id, with the raw row they were built from.
 * Every query-cache miss re-reads the whole table, but a row whose columns are
 * byte-identical to the last read maps to the same container, so only rows that
 * changed (or were never seen, e.g. written by an older version) pay for the
 * JSON parse and Joi validation. Comparing the stored row's columns, rather than
 * tracking writes, means a write path can never leave a stale entry behind.
 */
let parsedContainerRowCache = new Map<string, { row: Row; container: container.Container }>();

function isSameStoredRow(previous: Row, next: Row): boolean {
  // Both rows come from the same SELECT, so they carry the same columns.
  return Object.keys(previous).every((key) => previous[key] === next[key]);
}

function rowsToContainersReusingUnchanged(rows: Row[]): container.Container[] {
  const nextCache = new Map<string, { row: Row; container: container.Container }>();
  const containers = rows.map((row) => {
    const rowId = String(row.id);
    const cached = parsedContainerRowCache.get(rowId);
    if (cached && isSameStoredRow(cached.row, row)) {
      nextCache.set(rowId, cached);
      return cached.container;
    }
    const parsed = rowToContainer(row);
    nextCache.set(rowId, { row, container: parsed });
    return parsed;
  });
  parsedContainerRowCache = nextCache;
  return containers;
}

function getCachedOrComputedContainersByQuery(query: Record<string, unknown> = {}) {
  if (!db) {
    return [];
  }

  const queryEntries = getSafeContainerQueryEntries(query);
  const queryKey = getContainerQueryCacheKey(query);
  const cachedContainers = containersQueryCache.get(queryKey);
  if (cachedContainers) {
    setContainersQueryCache(queryKey, cachedContainers);
    return cachedContainers;
  }

  const excludeRollbackContainers = queryEntries.some(
    ([queryPath, queryValue]) => queryPath === 'excludeRollbackContainers' && queryValue === true,
  );
  const exactMatchEntries = queryEntries.filter(
    ([queryPath]) => !isContainerQueryControlKey(queryPath),
  );
  // No SQL WHERE translation: exact-match filtering runs in JS via the same
  // getValueByPath the query cache's reverse index already uses, so a dot
  // path like the ones LokiJS's `{'data.foo.bar': value}` filters used to
  // accept keeps matching identically instead of drifting from a
  // hand-written SQL equivalent.
  let containerList = rowsToContainersReusingUnchanged(db.prepare(CONTAINER_SELECT_ALL_SQL).all());
  // Stryker disable next-line ConditionalExpression,EqualityOperator: `every` over no entries is true, so the filter keeps every container; the guard only skips building a copy
  if (exactMatchEntries.length > 0) {
    containerList = containerList.filter((containerItem) =>
      exactMatchEntries.every(
        ([queryKeyEntry, queryValue]) =>
          getValueByPath(containerItem, queryKeyEntry) === queryValue,
      ),
    );
  }
  if (excludeRollbackContainers) {
    containerList = containerList.filter(
      (containerItem) => !container.isRollbackContainer(containerItem),
    );
  }
  const containerListSorted = containerList.sort(
    byValues([
      [(containerItem: container.Container) => containerItem.watcher, byString()],
      [(containerItem: container.Container) => containerItem.name, byString()],
      [(containerItem: container.Container) => containerItem.image.tag.value, byString()],
    ]),
  );
  setContainersQueryCache(queryKey, containerListSorted);
  return containerListSorted;
}

/**
 * Get all (filtered) containers without redacting sensitive env values.
 * Intended for internal callers that do not return container data to users.
 *
 * WARNING: this returns live validated container objects backed by LokiJS and
 * the query cache. Treat the returned containers as read-only. Call
 * `cloneContainer()` before mutating a container or passing it to code that may
 * mutate it.
 *
 * @param query
 * @param pagination
 * @returns {*}
 */
export function getContainersRaw(
  query: Record<string, unknown> = {},
  pagination: ContainerListPaginationOptions = {},
) {
  const containerListSorted = getCachedOrComputedContainersByQuery(query);
  return applyContainerListPagination(containerListSorted, pagination);
}

/**
 * Lightweight projection of a container for stats/summary callers.
 * Contains only scalar fields and a simple image sub-object with no shared
 * references to stored data. Callers that mutate these objects cannot affect
 * the store.
 */
export interface ContainerStatProjection {
  id: string;
  name: string;
  watcher: string;
  agent: string | undefined;
  status: string;
  updateAvailable: boolean;
  updateMaturityLevel: container.Container['updateMaturityLevel'];
  image: {
    id: string;
    name: string;
  };
  security: {
    scan: {
      summary: {
        critical: number;
        high: number;
      };
    };
  };
}

function projectContainerForStats(c: container.Container): ContainerStatProjection {
  return {
    id: c.id,
    name: c.name,
    watcher: c.watcher,
    agent: c.agent,
    status: c.status,
    updateAvailable: c.updateAvailable,
    updateMaturityLevel: c.updateMaturityLevel,
    image: {
      id: c.image.id,
      name: c.image.name,
    },
    security: {
      scan: {
        summary: {
          // The schema requires `summary` on every scan.
          critical: Number(c.security?.scan?.summary.critical ?? 0),
          high: Number(c.security?.scan?.summary.high ?? 0),
        },
      },
    },
  };
}

/**
 * Get lightweight stat projections for all (filtered) containers.
 * Returns newly-constructed objects containing only the scalar fields needed
 * by summary/stats callers (watchers, agents). Avoids structuredClone overhead
 * entirely — each projection is mutation-safe by construction (no shared
 * references to stored sub-objects).
 * @param query
 */
export function getContainersForStats(
  query: Record<string, unknown> = {},
): ContainerStatProjection[] {
  const containerListSorted = getCachedOrComputedContainersByQuery(query);
  return containerListSorted.map(projectContainerForStats);
}

export interface ContainerGpuProjection {
  id: string;
  name: string;
  watcher: string;
  agent?: string;
  status: string;
  gpus?: container.ContainerGpuAssignment[];
}

/** Every container with what GPU matching needs, without cloning the records. */
export function getContainersForGpu(): ContainerGpuProjection[] {
  return getCachedOrComputedContainersByQuery({}).map((c) => ({
    id: c.id,
    name: c.name,
    watcher: c.watcher,
    agent: c.agent,
    status: c.status,
    gpus: c.details?.gpus,
  }));
}

/**
 * Get the total number of (filtered) containers.
 * Uses cached query results when available and avoids cloning.
 * @param query
 */
export function getContainerCount(query: Record<string, unknown> = {}) {
  return getCachedOrComputedContainersByQuery(query).length;
}

/**
 * Get all (filtered) containers with sensitive env values redacted.
 * Use this API for all user-facing responses.
 * @param query
 * @param pagination
 * @returns {*}
 */
export function getContainers(
  query: Record<string, unknown> = {},
  pagination: ContainerListPaginationOptions = {},
) {
  return redactContainersRuntimeEnv(cloneContainers(getContainersRaw(query, pagination)));
}

/**
 * Get container by id.
 * @param id
 * @returns {null|Image}
 */
export function getContainer(id: string) {
  const row = db.prepare(CONTAINER_SELECT_BY_ID_SQL).get(id);
  if (row !== undefined) {
    return redactContainerRuntimeEnv(rowToContainer(row));
  }
  return undefined;
}

/**
 * Startup cleanup for rows written before #1523 stored env values raw, and again
 * for credential names the first pass did not know (`*_KEY`). Idempotent: only
 * rows whose details change are rewritten, and no lifecycle event is emitted.
 * Returns how many rows were rewritten and how many values were newly redacted.
 */
export function redactStoredRuntimeEnv(): { containers: number; values: number } {
  const rows = db
    .prepare('SELECT id, details FROM containers WHERE details LIKE \'%"env"%\'')
    .all();
  const update = db.prepare('UPDATE containers SET details = ? WHERE id = ?');
  let containers = 0;
  let values = 0;
  for (const row of rows) {
    const details = fromStoredJson(row.details as string);
    const next = toStoredJson(redactRuntimeDetailsForStorage(details));
    if (next !== row.details) {
      update.run(next, row.id);
      containers += 1;
      values += countNewlyRedactedEnvValues(details);
    }
  }
  if (containers > 0) {
    invalidateContainersCache();
  }
  return { containers, values };
}

/**
 * Startup cleanup for rows v1.8 wrote with credentials still in `image.registry.url`
 * (a self-hosted registry configured as `https://user:pass@host`). Stored rows never
 * pass back through `normalizeContainer`, so without this the userinfo keeps reaching
 * the containers API, SSE, metrics and UI caches. Idempotent: only rows whose URL
 * changes are rewritten, and no lifecycle event is emitted.
 */
export function redactStoredRegistryUrls(): { containers: number } {
  const rows = db.prepare("SELECT id, image FROM containers WHERE image LIKE '%@%'").all();
  const update = db.prepare('UPDATE containers SET image = ? WHERE id = ?');
  let containers = 0;
  for (const row of rows) {
    const image = fromStoredJson<{ registry?: { url?: unknown } }>(row.image as string);
    const url = image.registry?.url;
    if (typeof url !== 'string') {
      continue;
    }
    const stripped = stripUrlCredentials(url);
    if (stripped === url) {
      continue;
    }
    (image.registry as { url?: unknown }).url = stripped;
    update.run(toStoredJson(image), row.id);
    containers += 1;
  }
  if (containers > 0) {
    invalidateContainersCache();
  }
  return { containers };
}

function countNewlyRedactedEnvValues(details: unknown): number {
  // Only called for a row whose details changed, which implies an env array.
  const env = (details as { env: Array<{ key?: unknown; value?: unknown } | null> }).env;
  return env.filter(
    (entry) =>
      !!entry &&
      typeof entry.key === 'string' &&
      isSensitiveEnvEntry(entry as { key: string; value?: unknown }) &&
      entry.value !== REDACTED_ENV_VALUE,
  ).length;
}

/**
 * Get container by id without redacting sensitive env values.
 *
 * Used by the env reveal endpoint, and by every write-back path that persists
 * a container it fetched earlier (security scans, the scan scheduler). Sensitive
 * env values are redacted at rest (#1523), so "raw" now means the stored shape
 * without the API's `sensitive` markers, not the live values.
 * @param id
 */
export function getContainerRaw(id: string) {
  const row = db.prepare(CONTAINER_SELECT_BY_ID_SQL).get(id);
  if (row !== undefined) {
    return rowToContainer(row);
  }
  return undefined;
}

/**
 * Clear the `maturityGatePendingSince` marker directly on the stored doc,
 * bypassing the write-path recompute in `insertContainer`/`updateContainer`
 * (`getMaturityGatePendingSince` above deliberately preserves an existing
 * marker across ordinary writes so it survives until the gate-open
 * transition is observed). Used exclusively by the maturity-cleared
 * detection helper (`app/maturity/gate-watch.ts`), which must be able to
 * clear the marker synchronously — both silently when the raw update
 * disappears, and immediately before emitting the notification so a
 * concurrent caller observing the same container next sees it already
 * cleared.
 */
export function clearMaturityGatePendingSince(id: string): boolean {
  const row = db.prepare(CONTAINER_SELECT_BY_ID_SQL).get(id);
  if (
    !row ||
    !(
      typeof row.maturity_gate_pending_since === 'string' &&
      row.maturity_gate_pending_since.length > 0
    )
  ) {
    return false;
  }
  const containerBefore = rowToContainer(row);
  db.prepare('UPDATE containers SET maturity_gate_pending_since = NULL WHERE id = ?').run(id);
  // Stryker disable next-line ObjectLiteral: the cache check passes when either the before or the after record matches, and every query the after record matches that the before record does not (one on an absent marker) matches an empty object as well
  const containerAfter = { ...containerBefore, maturityGatePendingSince: undefined };
  invalidateContainersCacheForMutation(containerBefore, containerAfter);
  return true;
}

interface GroupPolicyStateRow {
  id: string;
  group: string | null;
  layer: Pick<container.Container, 'groupPolicy' | 'updatePolicySources'>;
}

function readGroupPolicyStateRows(): GroupPolicyStateRow[] {
  const rows = db.prepare(CONTAINER_SELECT_GROUP_POLICY_STATE_SQL).all() as unknown as Pick<
    ContainerRow,
    'id' | 'labels' | 'group_policy' | 'update_policy_sources'
  >[];
  return rows.map((row) => ({
    id: String(row.id),
    group: getContainerGroup({ labels: fromStoredJson(row.labels) }),
    layer: {
      groupPolicy: fromStoredJson(row.group_policy),
      updatePolicySources: fromStoredJson(row.update_policy_sources),
    },
  }));
}

export interface GroupPolicyReResolveResult {
  reResolved: number;
  /** Members whose write threw. They keep the old rule until their next write or restart. */
  failed: Array<{ id: string; error: string }>;
}

/**
 * Spec 7.3: re-resolve every stored member of `group` after its policy was created,
 * replaced or deleted, through the same `updateContainer` path an override edit takes, so
 * derived fields and container-updated events follow it exactly. Members are matched on the
 * group their current labels derive, plus any record whose stored snapshot still names the
 * group. Agent-owned records are included, connected or not.
 *
 * One synchronous loop with no await: nothing else runs until every member is written, so
 * no request or dispatch can observe a half-applied group. Only a crash interrupts it, and
 * `reconcileGroupPolicySnapshots` heals that at the next start. Call it after the policy
 * write has committed. A member whose write throws is skipped and reported in `failed`, so
 * the rest of the group is still re-resolved.
 */
export function reResolveGroupPolicyMembers(group: string): GroupPolicyReResolveResult {
  let reResolved = 0;
  const failed: GroupPolicyReResolveResult['failed'] = [];
  for (const row of readGroupPolicyStateRows()) {
    if (row.group !== group && row.layer.groupPolicy?.group !== group) {
      continue;
    }
    // One failing member never leaves the rest of the group on the old rule.
    try {
      updateContainer(getContainerRaw(row.id));
      reResolved += 1;
    } catch (error: unknown) {
      failed.push({ id: row.id, error: getErrorMessage(error) });
    }
  }
  return { reResolved, failed };
}

/**
 * Spec 7.3: at startup, rewrite every record whose snapshot, effective policy or sources
 * differ from what the current policies resolve to. That heals a crash part-way through
 * `reResolveGroupPolicyMembers` and the drift a downgrade to a build without group
 * policies leaves (it rewrites `update_policy` without the group layer and never touches
 * `group_policy`). A record no policy reaches and that carries no group layer is skipped
 * without being read in full, so a store with zero policies does no work and no writes.
 * Returns how many records it rewrote.
 */
export function reconcileGroupPolicySnapshots(): number {
  const resolutionKey = (record: container.Container) =>
    stableSerialize({
      groupPolicy: record.groupPolicy ?? null,
      updatePolicy: record.updatePolicy ?? null,
      updatePolicySources: record.updatePolicySources ?? {},
    });
  let reconciled = 0;
  for (const row of readGroupPolicyStateRows()) {
    const hasPolicy =
      // Stryker disable next-line ConditionalExpression: the policy map has no null key, so the lookup is undefined for a null group anyway; the guard only satisfies the string parameter type
      row.group !== null && groupPolicyStore.getGroupPolicyForGroup(row.group) !== undefined;
    if (!hasPolicy && !hasGroupPolicyLayer(row.layer)) {
      continue;
    }
    const stored = getContainerRaw(row.id);
    if (resolutionKey(finalizeGroupPolicyLayer(stored, stored)) === resolutionKey(stored)) {
      continue;
    }
    updateContainer(stored);
    reconciled += 1;
  }
  return reconciled;
}

/**
 * Rewrite every stored container of one override scope with the scope's current overrides,
 * the rows a mutation just changed the answer for. A row is every record whose identity key
 * over its canonical name equals the scope key, rollback-named records included, found the
 * way `findIdentitySiblings` finds them. Writes rows only; the caller emits `collected`
 * once the surrounding transaction has committed.
 */
function refreshLabelOverrideScope(
  scope: labelOverrideStore.LabelOverrideScope,
  collected: container.Container[],
): number {
  let refreshed = 0;
  const rows = db
    .prepare(
      "SELECT * FROM containers WHERE watcher = ? AND COALESCE(agent, '') = ? ORDER BY rowid",
    )
    .all(scope.watcher, scope.agent);
  for (const row of rows) {
    const current = rowToContainer(row);
    // Stryker disable next-line OptionalChaining: `current` is a stored, validated record with a watcher and name, so a scope always derives
    if (labelOverrideStore.deriveLabelOverrideScope(current)?.key !== scope.key) {
      continue;
    }
    const next = validateContainer({ ...current });
    applyLabelOwnedLayer(next, current);
    if (
      stableSerialize(pickLabelOwnedFlat(next)) === stableSerialize(pickLabelOwnedFlat(current)) &&
      stableSerialize(next.labelOwned ?? null) === stableSerialize(current.labelOwned ?? null)
    ) {
      continue;
    }
    const securityHash = getStoredContainerSecurityStateHash(current);
    updateContainerRow(next, securityHash);
    invalidateContainersCacheForMutation(current, next);
    refreshed += 1;
    if (
      !isRollbackContainerName(next.name) &&
      hasContainerChangedWithSecurityHashes(current, next, securityHash, securityHash)
    ) {
      collected.push(next);
    }
  }
  return refreshed;
}

export interface LabelOverrideMutationResult {
  /** The override row after the write, or `undefined` when the scope has none left. */
  record: labelOverrideStore.LabelOverrideRecord | undefined;
  /** False when `expectedRevision` did not match: nothing was written. */
  applied: boolean;
  /** How many stored containers were rewritten. */
  refreshed: number;
}

/**
 * Spec 7.5: set or remove label-owned overrides for the scope of `target`, and rewrite
 * every affected container row, in one transaction with no await between the revision
 * check and the commit. Nothing outside the store runs: no Docker call, no Compose write,
 * no trigger. `container-updated` is emitted once per rewritten row, after the commit.
 * @param target any container (or a bare name, watcher, agent and labels) in the scope
 * @param changes at most one per field
 * @param principal `user:<name>` or `api-key:<keyId>`
 * @param expectedRevision when given, the write applies only against this revision
 * @param inTransaction runs inside the transaction once a write has applied and the scope's
 * rows are rewritten; a throw rolls the whole mutation back (the caller's audit row goes here)
 */
export function mutateLabelOverrides(
  target: Pick<container.Container, 'name' | 'watcher' | 'agent' | 'labels'>,
  changes: readonly labelOverrideStore.LabelOverrideChange[],
  principal: string,
  expectedRevision?: number,
  inTransaction?: (write: labelOverrideStore.LabelOverrideWriteResult) => void,
): LabelOverrideMutationResult {
  const scope = labelOverrideStore.deriveLabelOverrideScope(target);
  if (scope === undefined) {
    throw new labelOverrideStore.LabelOverrideValidationError(
      '*',
      'A scope needs a watcher and a name',
    );
  }
  const collected: container.Container[] = [];
  const result = labelOverrideStore.transaction(() => {
    const write = labelOverrideStore.writeLabelOverrideChanges(
      scope,
      changes,
      principal,
      expectedRevision,
    );
    const refreshed = write.applied ? refreshLabelOverrideScope(scope, collected) : 0;
    if (write.applied) {
      inTransaction?.(write);
    }
    return { ...write, refreshed };
  });
  for (const payload of collected) {
    emitContainerUpdated(redactContainerRuntimeEnv({ ...payload }));
  }
  return result;
}

export interface LabelOverrideDeleteResult {
  /** The deleted row, or `undefined` when no row with that id was at `expectedRevision`. */
  record: labelOverrideStore.LabelOverrideRecord | undefined;
  /** How many stored containers were rewritten. */
  refreshed: number;
}

/**
 * Spec 7.5: delete a whole override row by id and revision, orphans included, and rewrite
 * every container it applied to, in one transaction. Like `mutateLabelOverrides`,
 * `container-updated` is emitted per rewritten row, after the commit.
 * @param id the override row id
 * @param expectedRevision the delete applies only against this revision
 * @param inTransaction runs inside the transaction with the deleted row; a throw rolls the
 * delete back
 */
export function deleteLabelOverrideAndRefresh(
  id: string,
  expectedRevision: number,
  inTransaction?: (record: labelOverrideStore.LabelOverrideRecord) => void,
): LabelOverrideDeleteResult {
  const collected: container.Container[] = [];
  const result = labelOverrideStore.transaction(() => {
    const record = labelOverrideStore.deleteLabelOverrideRow(id, expectedRevision);
    if (record === undefined) {
      return { record, refreshed: 0 };
    }
    const scope: labelOverrideStore.LabelOverrideScope = {
      key: record.scopeKey,
      agent: record.agent,
      watcher: record.watcher,
      kind: record.scopeKind,
      name: record.scopeName,
    };
    const refreshed = refreshLabelOverrideScope(scope, collected);
    inTransaction?.(record);
    return { record, refreshed };
  });
  for (const payload of collected) {
    emitContainerUpdated(redactContainerRuntimeEnv({ ...payload }));
  }
  return result;
}

interface DeleteContainerOptions {
  context?: ContainerLifecycleEventContext;
  /** A recreate: same identity, new Docker id. */
  replacementExpected?: boolean;
  /** Keep policy, rollback and timing data for a possible late recreate without announcing one. */
  retainLifecycle?: boolean;
  /**
   * DR-112: an identity change. Same Docker id, new identity — the record is being
   * deleted because another watcher or an agent is about to report the very same
   * container. Stashes the update policy under the id so the incoming record inherits
   * it, and nothing else: the lifecycle stash and the `replacementExpected` flag on
   * the removal event both key on identity and would not be read back.
   */
  identityChangeExpected?: boolean;
  /**
   * DR-147: Docker id of the removed row, recorded on the stash. A re-insert of that id
   * leaves the stash in place for the replacement, and any other id may still take it
   * (see UpdatePolicyRetentionCacheEntry). Only read with `replacementExpected`.
   */
  excludedContainerId?: string;
  /**
   * DR-147: Docker id of the replacement whose discovery caused this delete. Recorded
   * against the removed id so the old container, if it is still listed, is not stored
   * again while that replacement is stored. Only read with `replacementExpected`.
   */
  supersededByContainerId?: string;
  /**
   * #1280: a removal that may or may not be a recreate, reported by a source that
   * cannot say which (an agent's `dd:container-removed` carries only the id, and a
   * snapshot or inventory pass can drop a container before its replacement is listed).
   * Stashes the update policy under the identity key exactly as `replacementExpected`
   * does, so a same-identity container arriving later inherits it, but claims nothing
   * else: the removal event is not flagged as a replacement, so subscribers still clean
   * up after a container that is genuinely gone. Skipped when the replacement is already
   * stored, since it inherited the policy when it was inserted and a stash nobody
   * consumes would attach to the next container of that name. Also skipped when any
   * other stored record shares the identity key (replicas of one compose service share
   * it): the stash could land on the wrong replica, and losing a policy beats
   * misapplying it.
   */
  retainUpdatePolicy?: boolean;
}

function retainRecreateState(options: DeleteContainerOptions): boolean {
  return options.replacementExpected === true || options.retainLifecycle === true;
}

/**
 * Whether a delete stashes the record's update policy under its identity key for a
 * same-identity replacement to inherit.
 *
 * #1280: an agent-owned replacement can already be stored when its predecessor is
 * deleted, because a real-time dd:container-added landed first and the replacement
 * inherited the policy from the still-stored predecessor on insert. A later inventory
 * pass or snapshot that lists that replacement still flags the removal as
 * `replacementExpected`, and HA/MQTT need the flag to keep the replacement's discovery,
 * but the stash would never be consumed by it. It would sit under the identity key and
 * hand the policy to the next recreate, even after the user cleared it. Controller-local
 * records keep the unconditional stash, because their inserts never adopt from a live
 * predecessor (see getLivePredecessorUpdatePolicyOverrides).
 */
function shouldStashUpdatePolicyForReplacement(
  containerRaw,
  options: DeleteContainerOptions,
): boolean {
  // Nothing to retain means nothing to stash; skip the sibling lookups below, which read
  // every row of the record's watcher on its agent.
  if (Object.keys(getUpdatePolicyOverrides(containerRaw)).length === 0) {
    // Stryker disable next-line BooleanLiteral: stashUpdatePolicyUnderKey returns early on empty overrides, so `true` stashes nothing either; the early return only saves the sibling lookups
    return false;
  }
  if (retainRecreateState(options)) {
    return !(isAgentOwnedContainer(containerRaw) && findIdentitySiblings(containerRaw).length > 0);
  }
  return (
    options.retainUpdatePolicy === true && findIdentitySiblings(containerRaw, true).length === 0
  );
}

function recordSupersededPredecessor(predecessorId: string, replacementId: string) {
  supersededPredecessors.delete(predecessorId);
  supersededPredecessors.set(predecessorId, {
    replacementId,
    expiresAt: Date.now() + UPDATE_POLICY_RETENTION_CACHE_TTL_MS,
  });
  while (supersededPredecessors.size > UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES) {
    supersededPredecessors.delete(supersededPredecessors.keys().next().value as string);
  }
}

/**
 * DR-147: a replacement was just stored, so a superseded predecessor that got in ahead of
 * it (the scan listed the old container first) is a second row for the same container.
 */
function removeSupersededPredecessorRows(replacementId: string) {
  for (const [predecessorId, record] of [...supersededPredecessors]) {
    if (record.replacementId === replacementId && getContainerRaw(predecessorId)) {
      deleteContainer(predecessorId);
    }
  }
}

/**
 * DR-147: whether `incoming` is the renamed predecessor of a replacement and must not be
 * stored as a row of its own.
 *
 * A long health gate or a failed cleanup leaves the old container listed after the
 * replacement clears the discovery settle. Storing it would show a second row under the
 * same name. The signal is the supersession the watcher recorded when its discovery of
 * the replacement removed the old row (old id to replacement id, whether or not any policy
 * was retained), and it only counts while that replacement is stored right now. A
 * replacement that was rolled back or removed leaves the old container as the only copy,
 * which is tracked as usual. A predecessor row already stored while its replacement is stored is
 * removed on the spot (a concurrent watch can insert it after the replacement's cleanup ran).
 * After a restart the record is gone, so a container presenting
 * under Drydock's `-old-<timestamp>` rollback rename with a same-canonical-name record
 * stored is treated the same way. Controller-local only: agent-owned rows are handled by
 * the live-predecessor lookup.
 */
export function isRenamedPredecessorOfReplacement(incoming): boolean {
  if (isAgentOwnedContainer(incoming)) {
    return false;
  }
  const record = supersededPredecessors.get(incoming.id);
  const superseded =
    record !== undefined && record.expiresAt > Date.now() && getContainerRaw(record.replacementId);
  if (getContainerRaw(incoming.id)) {
    // A slow concurrent lookup let the predecessor in after the replacement's cleanup ran
    // and found nothing to remove. Heal it on the next look, with the normal removal event.
    if (superseded) {
      deleteContainer(incoming.id);
      return true;
    }
    return false;
  }
  if (superseded) {
    return true;
  }
  return isRollbackContainerName(incoming.name) && findIdentitySiblings(incoming).length > 0;
}

/**
 * Delete container by id.
 * @param id
 */
export function deleteContainer(id, options: DeleteContainerOptions = {}) {
  const container = getContainer(id);
  const containerRaw = getContainerRaw(id);
  if (container) {
    clearPendingFreshStateAfterManualUpdate(containerRaw);
    db.prepare(CONTAINER_DELETE_BY_ID_SQL).run(id);
    invalidateContainersCacheForMutation(containerRaw, undefined);
    containerSecurityStateHashCache.delete(id);
    if (options.replacementExpected === true && options.supersededByContainerId !== undefined) {
      recordSupersededPredecessor(id, options.supersededByContainerId);
    }
    if (shouldStashUpdatePolicyForReplacement(containerRaw, options)) {
      stashUpdatePolicyForReplacement(
        containerRaw,
        options.replacementExpected === true ? options.excludedContainerId : undefined,
      );
    }
    if (options.identityChangeExpected === true) {
      stashUpdatePolicyForIdentityChange(containerRaw);
    }
    // Held again here for a restart between the rollback and the replacement being seen.
    if (
      retainRecreateState(options) &&
      containerRaw.updateRollback &&
      !isRollbackContainerName(containerRaw.name) &&
      findIdentitySiblings(containerRaw).length === 0
    ) {
      retainUpdateRollback(containerRaw, containerRaw.updateRollback);
    }
    if (
      retainRecreateState(options) &&
      !isAgentOwnedContainer(containerRaw) &&
      !isRollbackContainerName(containerRaw.name) &&
      typeof containerRaw.updateDetectedAt === 'string'
    ) {
      const lifecycleCacheKey = deriveContainerIdentityKey(containerRaw);
      // Stryker disable next-line ConditionalExpression: unreachable, see the istanbul note below
      /* istanbul ignore else -- unreachable: containerRaw is the just-deleted stored
         document, so watcher and name are already schema-validated non-empty strings
         and a key always derives. */
      if (lifecycleCacheKey !== undefined) {
        updateLifecycleCache.delete(lifecycleCacheKey);
        const lifecycleEntry: UpdateLifecycleCacheEntry = {
          updateDetectedAt: containerRaw.updateDetectedAt,
          // The stored document is validated: each of these is an ISO string or absent.
          firstSeenAt: containerRaw.firstSeenAt,
          maturityGatePendingSince: containerRaw.maturityGatePendingSince,
          resultSignature: getResultSignature(containerRaw),
          expiresAt: Date.now() + UPDATE_LIFECYCLE_CACHE_TTL_MS,
        };
        updateLifecycleCache.set(lifecycleCacheKey, lifecycleEntry);
        // #556: write-through to the durable store so this stash survives the
        // cross-process recreation that IS drydock's own self-update (recreate
        // action -> SIGTERM -> shutdown()'s store.save() -> new process ->
        // rehydrateUpdateLifecycleCacheFromStore()).
        updateLifecycleCacheStore.upsertRecord({ cacheKey: lifecycleCacheKey, ...lifecycleEntry });
        if (updateLifecycleCache.size > UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES) {
          const nowMs = Date.now();
          for (const [expiredKey, expiredEntry] of updateLifecycleCache.entries()) {
            if (expiredEntry.expiresAt <= nowMs) {
              updateLifecycleCache.delete(expiredKey);
              updateLifecycleCacheStore.deleteRecord(expiredKey);
            }
          }
        }
        while (updateLifecycleCache.size > UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES) {
          const oldestLifecycleKey = updateLifecycleCache.keys().next().value;
          // Stryker disable next-line ConditionalExpression,BlockStatement: unreachable, the loop only runs while the cache holds more than its (positive) cap, so a first key exists
          /* istanbul ignore next */
          if (oldestLifecycleKey === undefined) {
            break;
          }
          updateLifecycleCache.delete(oldestLifecycleKey);
          updateLifecycleCacheStore.deleteRecord(oldestLifecycleKey);
        }
      }
    }
    if (!isRollbackContainerName(container.name)) {
      emitContainerRemoved(
        { ...container, replacementExpected: options.replacementExpected },
        ...(options.context ? [options.context] : []),
      );
    }
  }
}

/**
 * Repopulate the in-memory updateLifecycleCache Map from its durable store
 * counterpart. Called once at startup (see store/index.ts's createCollections())
 * after both the containers collection and the update-lifecycle-cache collection
 * have been created. Drops any record whose TTL already lapsed while the process
 * was down rather than resurrecting a stale stash (#556).
 *
 * listRecords() returns rows oldest-refreshed first (ORDER BY refresh_order),
 * so inserting straight from it in order reproduces the Map insertion order
 * the stash path's size-cap eviction reads as an LRU. Before finding 2
 * (roadmap 7-STORE slice 7 review) this iterated the SELECT's undefined
 * order instead, so a just-refreshed entry could resurface ahead of the row
 * it should have outlived.
 */
export function rehydrateUpdateLifecycleCacheFromStore(): void {
  const nowMs = Date.now();
  for (const record of updateLifecycleCacheStore.listRecords()) {
    if (record.expiresAt <= nowMs) {
      // Prune expired records from the durable store too, not just skip them —
      // otherwise a long-stopped process leaves dead rows in the collection
      // forever (it only ever grows via the write-through path elsewhere).
      updateLifecycleCacheStore.deleteRecord(record.cacheKey);
      continue;
    }
    updateLifecycleCache.set(record.cacheKey, {
      updateDetectedAt: record.updateDetectedAt,
      firstSeenAt: record.firstSeenAt,
      maturityGatePendingSince: record.maturityGatePendingSince,
      resultSignature: record.resultSignature,
      expiresAt: record.expiresAt,
    });
  }
}

/**
 * Repopulate the in-memory updatePolicyRetentionCache Map from its durable store
 * counterpart. Called once at startup (see store/index.ts's createCollections())
 * after both the containers collection and the update-policy-retention-cache
 * collection have been created. Drops any record whose TTL already lapsed while
 * the process was down rather than resurrecting a stale stash (#565).
 *
 * listRecords() returns rows oldest-refreshed first (ORDER BY refresh_order),
 * which is the order the stash path's Map-insertion-order eviction reads as
 * an LRU. This used to be reconstructed here by re-sorting on expiresAt —
 * every stash uses the same TTL, so ascending expiresAt approximated
 * ascending stash time — but that ties on equal timestamps and stops
 * approximating anything the moment the TTL changes between two stashes
 * (finding 2, roadmap 7-STORE slice 7 review). refresh_order is exact, so
 * the extra sort is gone and `surviving` is used in listRecords() order.
 */
export function rehydrateUpdatePolicyRetentionCacheFromStore(): void {
  const nowMs = Date.now();
  const surviving: updatePolicyRetentionCacheStore.UpdatePolicyRetentionCacheRecord[] = [];
  for (const record of updatePolicyRetentionCacheStore.listRecords()) {
    if (record.expiresAt <= nowMs) {
      // Prune expired records from the durable store too, not just skip them —
      // otherwise a long-stopped process leaves dead rows in the collection
      // forever (it only ever grows via the write-through path elsewhere).
      updatePolicyRetentionCacheStore.deleteRecord(record.cacheKey);
      continue;
    }
    surviving.push(record);
  }
  // Re-apply the cap here rather than leaving it to the next stash: lowering
  // DD_UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES between processes leaves the
  // store holding more rows than the new limit allows, and the stash path only
  // trims after it has already restored them.
  const overflow = Math.max(surviving.length - UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES, 0);
  for (const record of surviving.slice(0, overflow)) {
    updatePolicyRetentionCacheStore.deleteRecord(record.cacheKey);
  }
  for (const record of surviving.slice(overflow)) {
    updatePolicyRetentionCache.set(record.cacheKey, {
      updatePolicyOverrides: record.updatePolicyOverrides as container.ContainerUpdatePolicy,
      expiresAt: record.expiresAt,
      containerName: record.containerName,
    });
  }
}

export function _resetContainerStoreStateForTests() {
  clearContainersQueryCacheState();
  parsedContainerRowCache = new Map();
  securityStateCache.clear();
  updateLifecycleCache.clear();
  updatePolicyRetentionCache.clear();
  supersededPredecessors.clear();
  retainedUpdateRollbacks.clear();
  pendingFreshStateAfterManualUpdate.clear();
  containerSecurityStateHashCache.clear();
  securityStateObjectHashCache = new WeakMap<object, string>();
  securityStateCachePruneIterator = undefined;
}

export function _setSecurityStateCacheEntryForTests(
  cacheKey: string,
  entry: SecurityStateCacheEntry,
) {
  securityStateCache.set(cacheKey, entry);
}

export function _getSecurityStateCacheForTests() {
  return securityStateCache;
}

export function _getPendingFreshStateAfterManualUpdateForTests() {
  return pendingFreshStateAfterManualUpdate;
}

export function _pruneSecurityStateCacheForTests(nowMs = Date.now()) {
  pruneSecurityStateCache(nowMs);
}

export function _enforceSecurityStateCacheSizeLimitForTests() {
  enforceSecurityStateCacheSizeLimit();
}

export function _setContainersQueryCacheEntriesForTests(
  entries: Array<[string, container.Container[]]>,
) {
  clearContainersQueryCacheState();
  entries.forEach(([cacheKey, cacheValue]) => {
    containersQueryCache.set(cacheKey, cacheValue);
    indexContainerQueryCacheKey(cacheKey);
  });
}

export function _getContainersQueryCacheForTests() {
  return containersQueryCache;
}

export function _getUpdatePolicyRetentionCacheForTests() {
  return updatePolicyRetentionCache;
}

export function _invalidateContainersCacheForMutationForTests(containerBefore, containerAfter) {
  invalidateContainersCacheForMutation(containerBefore, containerAfter);
}

export function _getContainersQueryCacheReverseIndexForTests() {
  return containersQueryCacheReverseIndex;
}

export function _getContainersQueryCacheParsedEntriesForTests() {
  return containersQueryCacheParsedEntries;
}

export function _deleteContainersQueryCacheEntryForTests(cacheKey: string) {
  deleteContainersQueryCacheEntry(cacheKey);
}

export function _pruneSecurityStateCacheIncrementallyForTests(nowMs = Date.now()) {
  pruneSecurityStateCacheIncrementally(nowMs);
}

export function _getValueByPathForTests(source, path) {
  return getValueByPath(source, path);
}

export function _getUpdateLifecycleCacheForTests() {
  return updateLifecycleCache;
}

export function _setUpdateLifecycleCacheEntryForTests(
  cacheKey: string,
  entry: UpdateLifecycleCacheEntry,
) {
  updateLifecycleCache.set(cacheKey, entry);
}
