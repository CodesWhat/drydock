import * as event from '../event/index.js';
import { applyDeclarativeUpdatePolicy } from '../model/update-policy.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as container from './container.js';
import type { Database } from './db/driver.js';
import * as updateLifecycleCacheStore from './update-lifecycle-cache.js';
import * as updatePolicyRetentionCacheStore from './update-policy-retention-cache.js';

vi.mock('../event');

let db: Database;

beforeEach(() => {
  vi.resetAllMocks();
  container._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  container.createCollections(db);
  updateLifecycleCacheStore.createCollections(db);
  updatePolicyRetentionCacheStore.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  updateLifecycleCacheStore.clearCollectionForTesting();
  updatePolicyRetentionCacheStore.clearCollectionForTesting();
  db.close();
});

const NOW = new Date('2026-03-01T12:00:00.000Z');
const MATURE = { maturityMode: 'mature', maturityMinAgeDays: 5 };

function seedContainer(rawContainer: unknown): void {
  const row = container.buildImportedContainerRow(rawContainer);
  if (!row) {
    throw new Error(`test fixture failed container validation: ${JSON.stringify(rawContainer)}`);
  }
  container.insertImportedContainerRow(db, row);
}

function storedColumn(id: string, column: string) {
  return (
    db.prepare(`SELECT ${column} AS value FROM containers WHERE id = ?`).get(id) as never as {
      value: unknown;
    }
  ).value;
}

const SCAN = {
  scanner: 'trivy',
  image: 'img',
  scannedAt: '2026-01-01T00:00:00.000Z',
  status: 'passed',
  blockSeverities: [],
  blockingCount: 0,
  summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
  vulnerabilities: [],
};

describe('updateContainer policy and security merging', () => {
  test('policy sources from the caller replace the stored ones when the effective policy is written', () => {
    seedContainer(
      createContainerFixture({
        updatePolicy: MATURE,
        updatePolicySources: { maturityMode: 'label', maturityMinAgeDays: 'label' },
      }),
    );

    const updated = container.updateContainer(
      createContainerFixture({
        updatePolicy: { maturityMode: 'all' },
        updatePolicySources: { maturityMode: 'override' },
      }),
    );

    expect(updated.updatePolicySources).toEqual({ maturityMode: 'override' });
    expect(container.getContainerRaw(updated.id)?.updatePolicySources).toEqual({
      maturityMode: 'override',
    });
  });

  test('policy sources from the caller replace the stored ones when only overrides are written', () => {
    seedContainer(
      createContainerFixture({
        updatePolicy: MATURE,
        updatePolicySources: { maturityMode: 'label', maturityMinAgeDays: 'label' },
      }),
    );

    const updated = container.updateContainer(
      createContainerFixture({
        updatePolicyOverrides: { maturityMode: 'all' },
        updatePolicySources: { maturityMode: 'override' },
      }),
    );

    expect(updated.updatePolicySources).toEqual({ maturityMode: 'override' });
  });

  test('a write with no policy keys keeps the stored policy sources', () => {
    seedContainer(
      createContainerFixture({
        updatePolicy: MATURE,
        updatePolicySources: { maturityMode: 'label', maturityMinAgeDays: 'label' },
      }),
    );

    const updated = container.updateContainer(
      createContainerFixture({ updatePolicySources: { maturityMode: 'override' } }),
    );

    expect(updated.updatePolicySources).toEqual({
      maturityMode: 'label',
      maturityMinAgeDays: 'label',
    });
  });

  function seedLayeredPolicy() {
    const layered = applyDeclarativeUpdatePolicy(
      createContainerFixture({ updatePolicyOverrides: { skipTags: ['x'] } }) as never,
      { env: {}, label: { maturityMode: 'mature' } },
    );
    seedContainer(layered);
    expect(container.getContainerRaw(layered.id)).toMatchObject({
      updatePolicyDeclarative: { env: {}, label: { maturityMode: 'mature' } },
      updatePolicyOverrides: { skipTags: ['x'] },
      updatePolicySources: { maturityMode: 'label', skipTags: 'override' },
    });
  }

  test('clearing the effective policy drops the declarative, override and source layers with it', () => {
    seedLayeredPolicy();

    const updated = container.updateContainer(createContainerFixture({ updatePolicy: undefined }));

    expect(updated.updatePolicy).toBeUndefined();
    expect(updated.updatePolicyDeclarative).toBeUndefined();
    expect(updated.updatePolicyOverrides).toBeUndefined();
    expect(updated.updatePolicySources).toBeUndefined();
    expect(storedColumn(updated.id, 'update_policy_declarative')).toBeNull();
    expect(storedColumn(updated.id, 'update_policy_overrides')).toBeNull();
    expect(storedColumn(updated.id, 'update_policy_sources')).toBeNull();
  });

  test('writing a defined effective policy leaves the stored declarative and override layers alone', () => {
    seedLayeredPolicy();

    const updated = container.updateContainer(
      createContainerFixture({ updatePolicy: { maturityMode: 'mature' } }),
    );

    expect(updated.updatePolicyDeclarative).toEqual({ env: {}, label: { maturityMode: 'mature' } });
    expect(updated.updatePolicyOverrides).toEqual({ skipTags: ['x'] });
  });

  test('a security change is hashed, stored and announced even when nothing else changed', () => {
    seedContainer(createContainerFixture({ security: { scan: SCAN } }));
    const hashBefore = storedColumn('container-123456789', 'security_state_hash');
    const emitted = vi.spyOn(event, 'emitContainerUpdated');

    container.updateContainer(
      createContainerFixture({
        security: { scan: { ...SCAN, summary: { ...SCAN.summary, critical: 2 } } },
      }),
    );

    expect(storedColumn('container-123456789', 'security_state_hash')).not.toBe(hashBefore);
    expect(emitted).toHaveBeenCalledTimes(1);
  });

  test('a write that carries no security key keeps the stored security and its hash', () => {
    seedContainer(createContainerFixture({ security: { scan: SCAN } }));
    const hashBefore = storedColumn('container-123456789', 'security_state_hash');
    const emitted = vi.spyOn(event, 'emitContainerUpdated');

    const updated = container.updateContainer(createContainerFixture());

    expect(updated.security?.scan?.scanner).toBe('trivy');
    expect(storedColumn('container-123456789', 'security_state_hash')).toBe(hashBefore);
    expect(emitted).not.toHaveBeenCalled();
  });
});

describe('updateContainer rollback rename', () => {
  test('announces the removal of the pre-rename record once, when the container becomes a rollback', () => {
    seedContainer(createContainerFixture({ id: 'svc-1', name: 'svc' }));
    const removed = vi.spyOn(event, 'emitContainerRemoved');
    const updated = vi.spyOn(event, 'emitContainerUpdated');

    container.updateContainer(
      createContainerFixture({ id: 'svc-1', name: 'svc-old-1773933154786' }),
    );

    expect(removed).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith(expect.objectContaining({ id: 'svc-1', name: 'svc' }));
    expect(updated).not.toHaveBeenCalled();

    container.updateContainer(
      createContainerFixture({ id: 'svc-1', name: 'svc-old-1773933154786', status: 'exited' }),
    );

    expect(removed).toHaveBeenCalledTimes(1);
    expect(updated).not.toHaveBeenCalled();
  });
});

describe('exclude trigger label normalization', () => {
  test('derives both scoped exclude fields from their labels', () => {
    const saved = container.insertContainer({
      ...createContainerFixture(),
      labels: { 'dd.action.exclude': 'docker', 'dd.notification.exclude': 'slack' },
      triggerExclude: 'docker',
    });

    expect(saved.actionTriggerExclude).toBe('docker');
    expect(saved.notificationTriggerExclude).toBe('slack');
  });
});

describe('imported rows', () => {
  test('an override dependency source is stored as the declared one, or as none', () => {
    const row = container.buildImportedContainerRow(
      createContainerFixture({ dependsOn: ['db'], dependsOnSource: 'override' }),
    );

    expect(row).toBeDefined();
    expect(JSON.parse(String(row?.dependency_config))).toEqual({ dependsOn: ['db'] });
  });
});

describe('clearMaturityGatePendingSince', () => {
  test('treats an empty stored marker as no marker', () => {
    seedContainer(createContainerFixture({ id: 'blank' }));
    db.prepare("UPDATE containers SET maturity_gate_pending_since = '' WHERE id = 'blank'").run();

    expect(container.clearMaturityGatePendingSince('blank')).toBe(false);
    expect(storedColumn('blank', 'maturity_gate_pending_since')).toBe('');
  });
});

describe('startup redaction keeps the query cache honest', () => {
  test('a registry url rewrite invalidates cached listings', () => {
    const fixture = createContainerFixture({ id: 'legacy' });
    seedContainer({
      ...fixture,
      image: {
        ...fixture.image,
        registry: { ...fixture.image.registry, url: 'https://u:p@registry.example.com/v2' },
      },
    });
    expect(container.getContainersRaw()[0].image.registry.url).toContain('u:p@');

    expect(container.redactStoredRegistryUrls()).toEqual({ containers: 1 });

    expect(container.getContainersRaw()[0].image.registry.url).toBe(
      'https://registry.example.com/v2',
    );
  });

  test('a registry pass that rewrites nothing keeps cached listings', () => {
    seedContainer(createContainerFixture({ id: 'clean' }));
    container.getContainersRaw();

    expect(container.redactStoredRegistryUrls()).toEqual({ containers: 0 });

    expect(container._getContainersQueryCacheForTests().size).toBe(1);
  });

  test('an env pass that rewrites nothing keeps cached listings', () => {
    seedContainer(createContainerFixture({ id: 'clean' }));
    container.getContainersRaw();

    expect(container.redactStoredRuntimeEnv()).toEqual({ containers: 0, values: 0 });

    expect(container._getContainersQueryCacheForTests().size).toBe(1);
  });
});

describe('update policy retention cache stashing', () => {
  const max = container.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
  const retention = () => container._getUpdatePolicyRetentionCacheForTests();
  const live = NOW.getTime() + 1_000_000;

  function policyFixture(id: string, name: string) {
    return createContainerFixture({ id, name, watcher: 'local', updatePolicy: MATURE });
  }

  /** `count` preset entries; `expiredAt` maps an index to a custom expiry. */
  function presetEntries(count: number, expiredAt: Record<number, number> = {}) {
    for (let index = 0; index < count; index += 1) {
      retention().set(`::local::pre-${index}`, {
        updatePolicyOverrides: { maturityMode: 'all' },
        expiresAt: expiredAt[index] ?? live,
      });
      updatePolicyRetentionCacheStore.upsertRecord({
        cacheKey: `::local::pre-${index}`,
        updatePolicyOverrides: { maturityMode: 'all' },
        expiresAt: expiredAt[index] ?? live,
      });
    }
  }

  function stash(name: string) {
    seedContainer(policyFixture(`id-${name}`, name));
    container.deleteContainer(`id-${name}`, { replacementExpected: true });
  }

  const persistedKeys = () =>
    updatePolicyRetentionCacheStore.listRecords().map((record) => record.cacheKey);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  test('does not sweep expired entries while the stash only fills the cache to its cap', () => {
    presetEntries(max - 1, { 1: NOW.getTime() });

    stash('trigger');

    expect(retention().size).toBe(max);
    expect(retention().has('::local::pre-1')).toBe(true);
    expect(retention().has('::local::trigger')).toBe(true);
  });

  test('sweeps entries that expire exactly now before evicting live ones once over the cap', () => {
    presetEntries(max, { 1: NOW.getTime(), 2: NOW.getTime() - 1 });

    stash('trigger');

    expect(retention().has('::local::pre-1')).toBe(false);
    expect(retention().has('::local::pre-2')).toBe(false);
    expect(retention().has('::local::pre-0')).toBe(true);
    expect(retention().size).toBe(max - 1);
    expect(persistedKeys()).not.toContain('::local::pre-1');
    expect(persistedKeys()).not.toContain('::local::pre-2');
    expect(persistedKeys()).toContain('::local::pre-0');
  });

  test('evicts the oldest live entry from memory and storage when nothing has expired', () => {
    presetEntries(max);

    stash('trigger');

    expect(retention().size).toBe(max);
    expect(retention().has('::local::pre-0')).toBe(false);
    expect(retention().has('::local::pre-1')).toBe(true);
    expect(persistedKeys()).not.toContain('::local::pre-0');
    expect(persistedKeys()).toContain('::local::pre-1');
  });

  test('a stash without an excluded id carries no excludedContainerId at all', () => {
    stash('plain');

    const entry = retention().get('::local::plain');
    expect(entry).toBeDefined();
    expect(Object.hasOwn(entry as object, 'excludedContainerId')).toBe(false);
  });

  test('an entry that expires exactly now is not handed to the replacement', () => {
    retention().set('::local::myapp', {
      updatePolicyOverrides: MATURE,
      expiresAt: NOW.getTime(),
    });

    const inserted = container.insertContainer(
      createContainerFixture({ id: 'fresh', name: 'myapp', watcher: 'local' }),
    );

    expect(inserted.updatePolicy).toBeUndefined();
  });

  test('an entry that expires after now is handed to the replacement', () => {
    retention().set('::local::myapp', {
      updatePolicyOverrides: MATURE,
      expiresAt: NOW.getTime() + 1,
    });

    const inserted = container.insertContainer(
      createContainerFixture({ id: 'fresh', name: 'myapp', watcher: 'local' }),
    );

    expect(inserted.updatePolicy).toEqual(MATURE);
  });
});

describe('update lifecycle cache stashing', () => {
  const max = container.UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES;
  const lifecycle = () => container._getUpdateLifecycleCacheForTests();
  const live = NOW.getTime() + 1_000_000;

  function presetEntries(count: number, expiredAt: Record<number, number> = {}) {
    for (let index = 0; index < count; index += 1) {
      const entry = {
        updateDetectedAt: '2026-01-01T00:00:00.000Z',
        resultSignature: 'sig',
        expiresAt: expiredAt[index] ?? live,
      };
      container._setUpdateLifecycleCacheEntryForTests(`::local::pre-${index}`, entry);
      updateLifecycleCacheStore.upsertRecord({ cacheKey: `::local::pre-${index}`, ...entry });
    }
  }

  function stash(name: string) {
    const base = createContainerFixture();
    seedContainer({
      ...base,
      id: `id-${name}`,
      name,
      watcher: 'local',
      image: { ...base.image, tag: { ...base.image.tag, value: '1.0.0' } },
      result: { tag: '2.0.0' },
      updateDetectedAt: '2026-01-01T00:00:00.000Z',
    });
    container.deleteContainer(`id-${name}`, { replacementExpected: true });
  }

  const persistedKeys = () =>
    updateLifecycleCacheStore.listRecords().map((record) => record.cacheKey);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  test('does not sweep expired entries while the stash only fills the cache to its cap', () => {
    presetEntries(max - 1, { 1: NOW.getTime() });

    stash('trigger');

    expect(lifecycle().size).toBe(max);
    expect(lifecycle().has('::local::pre-1')).toBe(true);
    expect(lifecycle().has('::local::trigger')).toBe(true);
  });

  test('sweeps entries that expire exactly now before evicting live ones once over the cap', () => {
    presetEntries(max, { 1: NOW.getTime(), 2: NOW.getTime() - 1 });

    stash('trigger');

    expect(lifecycle().has('::local::pre-1')).toBe(false);
    expect(lifecycle().has('::local::pre-2')).toBe(false);
    expect(lifecycle().has('::local::pre-0')).toBe(true);
    expect(lifecycle().size).toBe(max - 1);
    expect(persistedKeys()).not.toContain('::local::pre-1');
    expect(persistedKeys()).toContain('::local::pre-0');
  });

  test('evicts the oldest live entry from memory and storage when nothing has expired', () => {
    presetEntries(max);

    stash('trigger');

    expect(lifecycle().size).toBe(max);
    expect(lifecycle().has('::local::pre-0')).toBe(false);
    expect(persistedKeys()).not.toContain('::local::pre-0');
    expect(persistedKeys()).toContain('::local::pre-1');
  });
});

describe('rehydrating the caches at startup', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  test('a lifecycle record that expires exactly now is dropped from memory and storage', () => {
    for (const [cacheKey, expiresAt] of [
      ['::local::edge', NOW.getTime()],
      ['::local::later', NOW.getTime() + 1],
    ] as const) {
      updateLifecycleCacheStore.upsertRecord({
        cacheKey,
        updateDetectedAt: '2026-01-01T00:00:00.000Z',
        resultSignature: 'sig',
        expiresAt,
      });
    }

    container.rehydrateUpdateLifecycleCacheFromStore();

    expect([...container._getUpdateLifecycleCacheForTests().keys()]).toEqual(['::local::later']);
    expect(updateLifecycleCacheStore.listRecords().map((record) => record.cacheKey)).toEqual([
      '::local::later',
    ]);
  });

  test('a retention record that expires exactly now is dropped from memory and storage', () => {
    for (const [cacheKey, expiresAt] of [
      ['::local::edge', NOW.getTime()],
      ['::local::later', NOW.getTime() + 1],
    ] as const) {
      updatePolicyRetentionCacheStore.upsertRecord({
        cacheKey,
        updatePolicyOverrides: MATURE,
        expiresAt,
      });
    }

    container.rehydrateUpdatePolicyRetentionCacheFromStore();

    expect([...container._getUpdatePolicyRetentionCacheForTests().keys()]).toEqual([
      '::local::later',
    ]);
    expect(updatePolicyRetentionCacheStore.listRecords().map((record) => record.cacheKey)).toEqual([
      '::local::later',
    ]);
  });
});

describe('superseded predecessors', () => {
  const max = container.UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES;
  const identity = (id: string, name = id) => ({ id, name, watcher: 'test' });

  function seedPair(predecessor: string, replacement = 'replacement') {
    seedContainer(createContainerFixture({ id: predecessor, name: predecessor }));
    if (!container.getContainerRaw(replacement)) {
      seedContainer(createContainerFixture({ id: replacement, name: 'replacement-name' }));
    }
  }

  test('a removal that names its replacement marks the old id as superseded', () => {
    seedPair('old');

    container.deleteContainer('old', {
      replacementExpected: true,
      supersededByContainerId: 'replacement',
    });

    expect(container.isRenamedPredecessorOfReplacement(identity('old'))).toBe(true);
  });

  test('a replacement-expected removal that names no replacement supersedes nothing', () => {
    seedPair('old');

    container.deleteContainer('old', { replacementExpected: true });

    expect(container.isRenamedPredecessorOfReplacement(identity('old'))).toBe(false);
  });

  test('naming a replacement without expecting one supersedes nothing', () => {
    seedPair('old');

    container.deleteContainer('old', { supersededByContainerId: 'replacement' });

    expect(container.isRenamedPredecessorOfReplacement(identity('old'))).toBe(false);
  });

  test('a plain removal supersedes nothing', () => {
    seedPair('old');

    container.deleteContainer('old');

    expect(container.isRenamedPredecessorOfReplacement(identity('old'))).toBe(false);
  });

  test('the supersession lapses exactly when its retention window ends', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    seedPair('old');
    container.deleteContainer('old', {
      replacementExpected: true,
      supersededByContainerId: 'replacement',
    });

    vi.setSystemTime(NOW.getTime() + container.UPDATE_POLICY_RETENTION_CACHE_TTL_MS - 1);
    expect(container.isRenamedPredecessorOfReplacement(identity('old'))).toBe(true);

    vi.setSystemTime(NOW.getTime() + container.UPDATE_POLICY_RETENTION_CACHE_TTL_MS);
    expect(container.isRenamedPredecessorOfReplacement(identity('old'))).toBe(false);
  });

  test('an empty agent string counts as a controller-local container', () => {
    seedPair('old');
    container.deleteContainer('old', {
      replacementExpected: true,
      supersededByContainerId: 'replacement',
    });

    expect(container.isRenamedPredecessorOfReplacement({ ...identity('old'), agent: '' })).toBe(
      true,
    );
    expect(container.isRenamedPredecessorOfReplacement({ ...identity('old'), agent: 'edge' })).toBe(
      false,
    );
  });

  test('keeps every supersession up to the cap and forgets the oldest one beyond it', () => {
    seedContainer(createContainerFixture({ id: 'replacement', name: 'replacement-name' }));
    for (let index = 0; index <= max; index += 1) {
      seedContainer(createContainerFixture({ id: `old-${index}`, name: `old-${index}` }));
    }

    for (let index = 0; index < max; index += 1) {
      container.deleteContainer(`old-${index}`, {
        replacementExpected: true,
        supersededByContainerId: 'replacement',
      });
    }

    expect(container.isRenamedPredecessorOfReplacement(identity('old-0'))).toBe(true);

    container.deleteContainer(`old-${max}`, {
      replacementExpected: true,
      supersededByContainerId: 'replacement',
    });

    expect(container.isRenamedPredecessorOfReplacement(identity('old-0'))).toBe(false);
    expect(container.isRenamedPredecessorOfReplacement(identity('old-1'))).toBe(true);
    expect(container.isRenamedPredecessorOfReplacement(identity(`old-${max}`))).toBe(true);
  });
});

describe('a retained update policy lookup that finds nothing in memory', () => {
  test('leaves durable records under the looked-up identity and id keys alone', () => {
    for (const cacheKey of ['::local::svc', 'id::svc-1']) {
      updatePolicyRetentionCacheStore.upsertRecord({
        cacheKey,
        updatePolicyOverrides: { maturityMode: 'all' },
        expiresAt: NOW.getTime() + 60_000,
      });
    }
    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);

    container.insertContainer(
      createContainerFixture({ id: 'svc-1', name: 'svc', watcher: 'local' }),
    );

    expect(updatePolicyRetentionCacheStore.listRecords().map((record) => record.cacheKey)).toEqual([
      '::local::svc',
      'id::svc-1',
    ]);
  });
});
