import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as container from './container.js';
import type { Database } from './db/driver.js';

vi.mock('../event');

let db: Database;

beforeEach(() => {
  vi.resetAllMocks();
  container._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  container.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

const securityCache = () => container._getSecurityStateCacheForTests();

function setSecurityEntry(key: string, expiresAt: number) {
  container._setSecurityStateCacheEntryForTests(key, { security: { key }, expiresAt });
}

describe('default cache lifetimes', () => {
  test('the security state cache keeps entries for fifteen minutes', () => {
    expect(container.SECURITY_STATE_CACHE_TTL_MS).toBe(15 * 60 * 1000);
  });

  test('the update lifecycle cache keeps entries for thirty minutes', () => {
    expect(container.UPDATE_LIFECYCLE_CACHE_TTL_MS).toBe(30 * 60 * 1000);
  });

  test('the update policy retention cache keeps entries for seven days', () => {
    expect(container.UPDATE_POLICY_RETENTION_CACHE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe('security state cache pruning boundaries', () => {
  const max = container.SECURITY_STATE_CACHE_MAX_ENTRIES;

  test('a full prune drops an entry that expires exactly now and keeps one that expires later', () => {
    setSecurityEntry('w::expires-now', 5_000);
    setSecurityEntry('w::expires-later', 5_001);

    container._pruneSecurityStateCacheForTests(5_000);

    expect(securityCache().has('w::expires-now')).toBe(false);
    expect(securityCache().has('w::expires-later')).toBe(true);
  });

  test('a full prune keeps every entry while the active count equals the cap', () => {
    for (let index = 0; index < max; index += 1) {
      setSecurityEntry(`w::${index}`, 10_000);
    }

    container._pruneSecurityStateCacheForTests(5_000);

    expect(securityCache().size).toBe(max);
    expect(securityCache().has('w::0')).toBe(true);
  });

  test('a full prune trims every overflowing entry, oldest first', () => {
    for (let index = 0; index < max + 3; index += 1) {
      setSecurityEntry(`w::${index}`, 10_000);
    }

    container._pruneSecurityStateCacheForTests(5_000);

    expect(securityCache().size).toBe(max);
    expect(securityCache().has('w::0')).toBe(false);
    expect(securityCache().has('w::1')).toBe(false);
    expect(securityCache().has('w::2')).toBe(false);
    expect(securityCache().has('w::3')).toBe(true);
    expect(securityCache().has(`w::${max + 2}`)).toBe(true);
  });

  test('the size limit hook trims the cache down to the cap without touching younger entries', () => {
    for (let index = 0; index < max + 2; index += 1) {
      setSecurityEntry(`w::${index}`, 10_000);
    }

    container._enforceSecurityStateCacheSizeLimitForTests();

    expect(securityCache().size).toBe(max);
    expect(securityCache().has('w::0')).toBe(false);
    expect(securityCache().has('w::1')).toBe(false);
    expect(securityCache().has('w::2')).toBe(true);
  });

  test('caching exactly the cap keeps the oldest entry', () => {
    for (let index = 0; index < max; index += 1) {
      container.cacheSecurityState('cap', `c-${index}`, { index });
    }

    expect(securityCache().size).toBe(max);
    expect(securityCache().has('cap::c-0')).toBe(true);
  });

  test('re-caching a key makes it the newest entry', () => {
    container.cacheSecurityState('lru', 'first', { v: 1 });
    container.cacheSecurityState('lru', 'second', { v: 1 });
    container.cacheSecurityState('lru', 'first', { v: 2 });
    for (let index = 0; index < max - 1; index += 1) {
      container.cacheSecurityState('lru', `filler-${index}`, { index });
    }

    expect(securityCache().size).toBe(max);
    expect(securityCache().has('lru::second')).toBe(false);
    expect(container.getCachedSecurityState('lru', 'first')).toEqual({ v: 2 });
  });

  test('an entry that expires exactly now is expired and evicted on read', () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000);
    setSecurityEntry('w::boundary', 5_000);

    expect(container.getCachedSecurityState('w', 'boundary')).toBeUndefined();
    expect(securityCache().has('w::boundary')).toBe(false);
  });

  test('clearing all cached security state empties the cache', () => {
    container.cacheSecurityState('w', 'a', { v: 1 });
    container.cacheSecurityState('w', 'b', { v: 2 });

    container.clearAllCachedSecurityState();

    expect(securityCache().size).toBe(0);
  });
});

describe('incremental security state pruning', () => {
  test('removes an entry that expires exactly now and keeps a later one', () => {
    setSecurityEntry('w::expires-now', 5_000);
    setSecurityEntry('w::expires-later', 5_001);

    container._pruneSecurityStateCacheIncrementallyForTests(5_000);

    expect(securityCache().has('w::expires-now')).toBe(false);
    expect(securityCache().has('w::expires-later')).toBe(true);
  });

  test('scans exactly ten entries per call', () => {
    for (let index = 0; index < 25; index += 1) {
      setSecurityEntry(`w::${index}`, 1_000);
    }

    container._pruneSecurityStateCacheIncrementallyForTests(5_000);
    expect(securityCache().size).toBe(15);
    container._pruneSecurityStateCacheIncrementallyForTests(5_000);
    expect(securityCache().size).toBe(5);
    container._pruneSecurityStateCacheIncrementallyForTests(5_000);
    expect(securityCache().size).toBe(0);
  });

  test('continues from where the previous call stopped', () => {
    for (let index = 0; index < 10; index += 1) {
      setSecurityEntry(`live::${index}`, 10_000);
    }
    for (let index = 0; index < 10; index += 1) {
      setSecurityEntry(`dead::${index}`, 1_000);
    }

    container._pruneSecurityStateCacheIncrementallyForTests(5_000);
    expect(securityCache().size).toBe(20);

    container._pruneSecurityStateCacheIncrementallyForTests(5_000);
    expect(securityCache().size).toBe(10);
    expect(securityCache().has('live::0')).toBe(true);
    expect(securityCache().has('dead::0')).toBe(false);
  });

  test('starts over from the first entry once a pass has finished', () => {
    for (let index = 0; index < 3; index += 1) {
      setSecurityEntry(`live::${index}`, 10_000);
    }
    container._pruneSecurityStateCacheIncrementallyForTests(5_000);

    for (let index = 0; index < 3; index += 1) {
      setSecurityEntry(`late::${index}`, 1_000);
    }
    container._pruneSecurityStateCacheIncrementallyForTests(5_000);

    expect(securityCache().size).toBe(3);
    expect(securityCache().has('late::0')).toBe(false);
  });
});

describe('container query cache index maintenance', () => {
  const keyAgentWatcher = '[["agent","x"],["watcher","a"]]';
  const keyWatcher = '[["watcher","a"]]';

  test('a cache key that is a JSON string rather than an array is recorded as malformed', () => {
    container._setContainersQueryCacheEntriesForTests([['""', []]]);

    expect(container._getContainersQueryCacheParsedEntriesForTests().get('""')).toBeNull();
  });

  test('deleting an entry unindexes it and keeps keys that share a path value indexed', () => {
    container._setContainersQueryCacheEntriesForTests([
      [keyAgentWatcher, []],
      [keyWatcher, []],
    ]);
    const reverseIndex = container._getContainersQueryCacheReverseIndexForTests();
    const parsed = container._getContainersQueryCacheParsedEntriesForTests();

    container._deleteContainersQueryCacheEntryForTests(keyAgentWatcher);

    expect(container._getContainersQueryCacheForTests().has(keyAgentWatcher)).toBe(false);
    expect(parsed.has(keyAgentWatcher)).toBe(false);
    expect(reverseIndex.has('agent')).toBe(false);
    expect([...(reverseIndex.get('watcher')?.get('"a"') ?? [])]).toEqual([keyWatcher]);

    container._deleteContainersQueryCacheEntryForTests(keyWatcher);

    expect(parsed.size).toBe(0);
    expect(reverseIndex.size).toBe(0);
  });

  test('deleting one key leaves other values of the same path indexed', () => {
    container._setContainersQueryCacheEntriesForTests([
      ['[["watcher","a"]]', []],
      ['[["watcher","b"]]', []],
    ]);
    const reverseIndex = container._getContainersQueryCacheReverseIndexForTests();

    container._deleteContainersQueryCacheEntryForTests('[["watcher","a"]]');

    expect(reverseIndex.get('watcher')?.has('"a"')).toBe(false);
    expect(reverseIndex.get('watcher')?.has('"b"')).toBe(true);
  });

  test('a query that mixes a control key with a filter is invalidated by any write', () => {
    container.insertContainer(createContainerFixture({ id: 'q1', name: 'q1', watcher: 'a' }));
    container.getContainersRaw({ watcher: 'a', excludeRollbackContainers: true });
    expect(container._getContainersQueryCacheForTests().size).toBe(1);

    container.insertContainer(createContainerFixture({ id: 'q2', name: 'q2', watcher: 'b' }));

    expect(container._getContainersQueryCacheForTests().size).toBe(0);
  });

  test('an unrelated write keeps a purely filtered query cached', () => {
    container.insertContainer(createContainerFixture({ id: 'q1', name: 'q1', watcher: 'a' }));
    container.getContainersRaw({ watcher: 'a' });

    container.insertContainer(createContainerFixture({ id: 'q2', name: 'q2', watcher: 'b' }));

    expect(container._getContainersQueryCacheForTests().size).toBe(1);
  });
});

describe('container query cache capacity', () => {
  const maxEntries = container.CONTAINERS_QUERY_CACHE_MAX_ENTRIES;
  const keyOf = (index: number | string) => `[["watcher","w${index}"]]`;

  function fillToCapacity() {
    container.insertContainer(createContainerFixture({ id: 'seed', name: 'seed' }));
    for (let index = 0; index < maxEntries; index += 1) {
      container.getContainersRaw({ watcher: `w${index}` });
    }
    expect(container._getContainersQueryCacheForTests().size).toBe(maxEntries);
  }

  test('a cache hit at capacity evicts nothing else', () => {
    fillToCapacity();

    container.getContainersRaw({ watcher: 'w1' });

    const cache = container._getContainersQueryCacheForTests();
    expect(cache.size).toBe(maxEntries);
    expect(cache.has(keyOf(0))).toBe(true);
  });

  test('a cache hit makes that query the newest, so the next eviction takes another one', () => {
    fillToCapacity();

    container.getContainersRaw({ watcher: 'w0' });
    container.getContainersRaw({ watcher: 'brand-new' });

    const cache = container._getContainersQueryCacheForTests();
    expect(cache.size).toBe(maxEntries);
    expect(cache.has(keyOf(0))).toBe(true);
    expect(cache.has(keyOf(1))).toBe(false);
  });
});

describe('container list pagination', () => {
  beforeEach(() => {
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      container.insertContainer(createContainerFixture({ id: name, name }));
    }
  });

  const names = (pagination: object) =>
    container.getContainersRaw({}, pagination as never).map((item) => item.name);

  test('without pagination the cached list itself comes back', () => {
    expect(container.getContainersRaw()).toBe(container.getContainersRaw());
    expect(container.getContainersRaw({}, { limit: 0, offset: 0 })).toBe(
      container.getContainersRaw(),
    );
  });

  test('non-finite or non-numeric limits and offsets count as unset', () => {
    expect(names({ limit: Number.NaN })).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(names({ limit: '2' })).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(names({ limit: 2, offset: Number.NaN })).toEqual(['a', 'b']);
    expect(names({ offset: Number.POSITIVE_INFINITY })).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(names({ offset: '2' })).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  test('limits and offsets are truncated and clamped at zero', () => {
    expect(names({ limit: 2.9 })).toEqual(['a', 'b']);
    expect(names({ limit: -3 })).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(names({ offset: 1.9, limit: 2 })).toEqual(['b', 'c']);
    expect(names({ offset: -1, limit: 2 })).toEqual(['a', 'b']);
    expect(names({ offset: 3 })).toEqual(['d', 'e']);
  });

  test('a sort callback orders a copy and leaves the cached order alone', () => {
    const reversed = names({ sort: (list: unknown[]) => list.reverse(), limit: 2 });

    expect(reversed).toEqual(['e', 'd']);
    expect(names({})).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('getValueByPath', () => {
  test('refuses prototype-reaching segments', () => {
    const source = { a: { b: 1 } };

    expect(container._getValueByPathForTests(source, '__proto__')).toBeUndefined();
    expect(container._getValueByPathForTests(source, 'constructor')).toBeUndefined();
    expect(container._getValueByPathForTests(source, 'a.constructor')).toBeUndefined();
    expect(container._getValueByPathForTests(source, 'prototype')).toBeUndefined();
    expect(container._getValueByPathForTests(source, 'a.b')).toBe(1);
  });

  test('stops at the first non-object value instead of reading into it', () => {
    expect(container._getValueByPathForTests({ a: 'abc' }, 'a.length')).toBeUndefined();
    expect(container._getValueByPathForTests({ a: 0 }, 'a.toFixed')).toBeUndefined();
    expect(container._getValueByPathForTests({ a: 5 }, 'a.valueOf')).toBeUndefined();
    expect(container._getValueByPathForTests({ a: null }, 'a.b')).toBeUndefined();
    expect(container._getValueByPathForTests({ a: false }, 'a.b')).toBeUndefined();
    expect(container._getValueByPathForTests(undefined, 'a')).toBeUndefined();
  });
});

describe('cloneContainer', () => {
  test('re-attaches resultChanged as a non-enumerable, writable, configurable function', () => {
    const resultChanged = () => true;
    const source = { id: 'x', nested: { value: 1 } };
    Object.defineProperty(source, 'resultChanged', {
      value: resultChanged,
      enumerable: false,
      writable: true,
      configurable: true,
    });

    const cloned = container.cloneContainer(source);

    expect(cloned).not.toBe(source);
    expect(cloned.nested).not.toBe(source.nested);
    expect(Object.getOwnPropertyDescriptor(cloned, 'resultChanged')).toEqual({
      value: resultChanged,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    expect(Object.keys(cloned)).toEqual(['id', 'nested']);
  });

  test('does not add resultChanged when the source has none', () => {
    const cloned = container.cloneContainer({ id: 'x' });

    expect(Object.hasOwn(cloned, 'resultChanged')).toBe(false);
  });

  test('passes null and undefined through', () => {
    expect(container.cloneContainer(null)).toBeNull();
    expect(container.cloneContainer(undefined)).toBeUndefined();
  });

  test('never tries to define a property on a primitive', () => {
    const numberProto = Number.prototype as unknown as Record<string, unknown>;
    numberProto.resultChanged = () => true;
    try {
      expect(container.cloneContainer(5)).toBe(5);
      expect(container.cloneContainer(0)).toBe(0);
    } finally {
      delete numberProto.resultChanged;
    }
  });
});

describe('rollback container filtering', () => {
  beforeEach(() => {
    container.insertContainer(createContainerFixture({ id: 'live', name: 'svc', watcher: 'a' }));
    container.insertContainer(
      createContainerFixture({
        id: 'old',
        name: 'svc-old-1773933154786',
        watcher: 'a',
        result: { tag: 'newer' },
      }),
    );
  });

  const ids = (query: Record<string, unknown>) =>
    container
      .getContainersRaw(query)
      .map((item) => item.id)
      .sort();

  test('rollback containers are listed unless the control key asks to drop them', () => {
    expect(ids({})).toEqual(['live', 'old']);
    expect(ids({ watcher: 'a' })).toEqual(['live', 'old']);
    expect(ids({ excludeRollbackContainers: false })).toEqual(['live', 'old']);
    expect(ids({ excludeRollbackContainers: true })).toEqual(['live']);
    expect(ids({ watcher: 'a', excludeRollbackContainers: true })).toEqual(['live']);
  });

  test('an unrelated boolean filter does not drop rollback containers', () => {
    expect(container.getContainerRaw('old')?.updateAvailable).toBe(true);

    expect(ids({ updateAvailable: true })).toEqual(['old']);
  });
});

describe('container stats projection', () => {
  test('carries the critical and high vulnerability counts', () => {
    container.insertContainer(
      createContainerFixture({
        id: 'scanned',
        name: 'scanned',
        security: {
          scan: {
            scanner: 'trivy',
            image: 'img',
            scannedAt: '2026-01-01T00:00:00.000Z',
            status: 'passed',
            blockSeverities: [],
            blockingCount: 0,
            summary: { unknown: 0, low: 0, medium: 0, high: 4, critical: 3 },
            vulnerabilities: [],
          },
        },
      }),
    );

    const [projection] = container.getContainersForStats();

    expect(projection.security.scan.summary).toEqual({ critical: 3, high: 4 });
  });

  test('reports zero counts when no scan is stored', () => {
    container.insertContainer(createContainerFixture({ id: 'bare', name: 'bare' }));
    container.insertContainer(
      createContainerFixture({
        id: 'no-scan',
        name: 'no-scan',
        security: {},
      }),
    );

    const projections = container.getContainersForStats();

    expect(projections.map((projection) => projection.security.scan.summary)).toEqual([
      { critical: 0, high: 0 },
      { critical: 0, high: 0 },
    ]);
  });
});

describe('query cache invalidation against a hand-built reverse index', () => {
  /** One cached query under `k`, reachable from `path` when a container's value there serialises to `valueKey`. */
  function indexQuery(path: string, valueKey: string, parsedEntries: unknown[] = []) {
    container._getContainersQueryCacheForTests().set('k', []);
    container
      ._getContainersQueryCacheParsedEntriesForTests()
      .set('k', parsedEntries as [string, unknown][]);
    container
      ._getContainersQueryCacheReverseIndexForTests()
      .set(path, new Map([[valueKey, new Set(['k'])]]));
  }

  const isCached = () => container._getContainersQueryCacheForTests().has('k');

  test('a container without the indexed path matches the undefined sentinel', () => {
    indexQuery('ghost', '__undefined__');

    container._invalidateContainersCacheForMutationForTests(undefined, { id: 'a' });

    expect(isCached()).toBe(false);
  });

  test('a value that cannot be serialised is keyed by its string form', () => {
    indexQuery('ghost', '__nonjson__:1');

    container._invalidateContainersCacheForMutationForTests(undefined, { id: 'a', ghost: 1n });

    expect(isCached()).toBe(false);
  });

  test('a value that serialises is keyed by its JSON, not by the sentinel', () => {
    indexQuery('ghost', '__undefined__');

    container._invalidateContainersCacheForMutationForTests(undefined, { id: 'a', ghost: 'x' });

    expect(isCached()).toBe(true);
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 5],
    ['a string', 'text'],
  ])('%s as the container before or after the write is never indexed', (_label, nonObject) => {
    indexQuery('ghost', '__undefined__');

    container._invalidateContainersCacheForMutationForTests(nonObject, { id: 'a', ghost: 'x' });
    container._invalidateContainersCacheForMutationForTests({ id: 'a', ghost: 'x' }, nonObject);

    expect(isCached()).toBe(true);
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 5],
  ])('%s never matches a cached query', (_label, nonObject) => {
    // Reached through `other`, so only the match check can keep it cached.
    indexQuery('other', '"v"', [['ghost', undefined]]);

    container._invalidateContainersCacheForMutationForTests(nonObject, {
      id: 'a',
      other: 'v',
      ghost: 'x',
    });

    expect(isCached()).toBe(true);
  });
});
