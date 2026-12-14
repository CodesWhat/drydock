import { createHash } from 'node:crypto';
import type { ContainerLifecycleEventContext } from '../event/index.js';
import * as event from '../event/index.js';
import type { Container } from '../model/container.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as container from './container.js';
import type { Database } from './db/driver.js';
import * as groupPolicy from './group-policy.js';
import * as labelOverride from './label-override.js';
import * as updateLifecycleCacheStore from './update-lifecycle-cache.js';

vi.mock('../event');

let db: Database;

beforeEach(() => {
  vi.resetAllMocks();
  container._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  container.createCollections(db);
  groupPolicy.createCollections(db);
  labelOverride.createCollections(db);
  updateLifecycleCacheStore.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  updateLifecycleCacheStore.clearCollectionForTesting();
  labelOverride.clearCollectionForTesting();
  groupPolicy.clearCollectionForTesting();
  db.close();
});

const NOW = new Date('2026-03-01T12:00:00.000Z');
const CONTEXT: ContainerLifecycleEventContext = {
  origin: 'inventory',
  operationId: 'op-1',
  source: { type: 'docker', name: 'local' },
};

function seedContainer(rawContainer: unknown): void {
  const row = container.buildImportedContainerRow(rawContainer);
  if (!row) {
    throw new Error(`test fixture failed container validation: ${JSON.stringify(rawContainer)}`);
  }
  container.insertImportedContainerRow(db, row);
}

function column(id: string, name: string) {
  return (
    db.prepare(`SELECT ${name} AS value FROM containers WHERE id = ?`).get(id) as never as {
      value: unknown;
    }
  ).value;
}

function withUpdate(overrides: Record<string, unknown> = {}) {
  const base = createContainerFixture();
  return {
    ...base,
    image: { ...base.image, tag: { ...base.image.tag, value: '1.0.0' } },
    result: { tag: '2.0.0' },
    ...overrides,
  };
}

const details = (startedAt: string) => ({ ports: [], volumes: [], env: [], startedAt });

describe('health transitions only fire for an incoming unhealthy read', () => {
  test.each([
    ['healthy', 'healthy'],
    ['healthy', 'starting'],
    ['starting', 'healthy'],
    ['unhealthy', 'healthy'],
    ['unhealthy', 'starting'],
  ])('%s to %s does not emit, even when the container restarted', (before, after) => {
    seedContainer(
      createContainerFixture({ health: before, details: details('2026-01-01T00:00:00.000Z') }),
    );
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainer(
      createContainerFixture({ health: after, details: details('2026-01-02T00:00:00.000Z') }),
    );

    expect(emitted).not.toHaveBeenCalled();
  });

  test('a field patch to a healthy read does not emit either', () => {
    seedContainer(
      createContainerFixture({ health: 'healthy', details: details('2026-01-01T00:00:00.000Z') }),
    );
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainerFields('container-123456789', {
      health: 'healthy',
      details: details('2026-01-02T00:00:00.000Z'),
    });

    expect(emitted).not.toHaveBeenCalled();
  });
});

describe('updateContainerFields health transitions', () => {
  test('a patch that does not touch health emits no health transition', () => {
    seedContainer(createContainerFixture({ health: 'healthy' }));
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainerFields('container-123456789', { status: 'exited' });

    expect(emitted).not.toHaveBeenCalled();
  });

  test('a patch into unhealthy emits one transition with the previous health', () => {
    seedContainer(createContainerFixture({ health: 'healthy' }));
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainerFields('container-123456789', { health: 'unhealthy' });

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted.mock.calls[0][0]).toMatchObject({
      previousHealth: 'healthy',
      health: 'unhealthy',
    });
  });

  test('a patch that turns the container into a rollback emits no health transition', () => {
    seedContainer(createContainerFixture({ health: 'healthy' }));
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainerFields('container-123456789', {
      health: 'unhealthy',
      name: 'test-old-1773933154786',
    });

    expect(emitted).not.toHaveBeenCalled();
  });
});

describe('lifecycle events carry their context', () => {
  test('insertContainer hands the context to the added event', () => {
    const added = vi.spyOn(event, 'emitContainerAdded');

    container.insertContainer(createContainerFixture(), CONTEXT);

    expect(added).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-123456789' }),
      CONTEXT,
    );
  });

  test('insertContainer without a context emits with the payload alone', () => {
    const added = vi.spyOn(event, 'emitContainerAdded');

    container.insertContainer(createContainerFixture());

    expect(added.mock.calls[0]).toHaveLength(1);
  });

  test('a field patch hands the context to the updated event', () => {
    seedContainer(createContainerFixture());
    const updated = vi.spyOn(event, 'emitContainerUpdated');

    container.updateContainerFields('container-123456789', { status: 'exited' }, CONTEXT);

    expect(updated).toHaveBeenCalledWith(expect.objectContaining({ status: 'exited' }), CONTEXT);
  });

  test('a field patch that renames into a rollback hands the context to the removed event', () => {
    seedContainer(createContainerFixture());
    const removed = vi.spyOn(event, 'emitContainerRemoved');

    container.updateContainerFields(
      'container-123456789',
      { name: 'test-old-1773933154786' },
      CONTEXT,
    );

    expect(removed).toHaveBeenCalledWith(expect.objectContaining({ name: 'test' }), CONTEXT);
  });

  test('deleteContainer hands its context to the removed event', () => {
    seedContainer(createContainerFixture());
    const removed = vi.spyOn(event, 'emitContainerRemoved');

    container.deleteContainer('container-123456789', { context: CONTEXT });

    expect(removed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-123456789' }),
      CONTEXT,
    );
  });

  test('deleteContainer without a context emits the removal alone', () => {
    seedContainer(createContainerFixture());
    const removed = vi.spyOn(event, 'emitContainerRemoved');

    container.deleteContainer('container-123456789');

    expect(removed.mock.calls[0]).toHaveLength(1);
  });
});

describe('exact-match query filtering', () => {
  test('every filter entry has to match', () => {
    container.insertContainer(createContainerFixture({ id: 'ax', name: 'x', watcher: 'a' }));
    container.insertContainer(createContainerFixture({ id: 'ay', name: 'y', watcher: 'a' }));
    container.insertContainer(createContainerFixture({ id: 'bx', name: 'x', watcher: 'b' }));

    const ids = (query: Record<string, unknown>) =>
      container.getContainersRaw(query).map((c) => c.id);

    expect(ids({ watcher: 'a', name: 'x' })).toEqual(['ax']);
    expect(ids({ name: 'x' }).sort()).toEqual(['ax', 'bx']);
    expect(ids({ watcher: 'a', name: 'nope' })).toEqual([]);
    expect(container.getContainerCount({ watcher: 'a', name: 'x' })).toBe(1);
  });
});

describe('policy retention for an identity change', () => {
  test('a container without overrides stashes nothing', () => {
    seedContainer(createContainerFixture({ id: 'plain', name: 'plain', watcher: 'local' }));

    container.deleteContainer('plain', { identityChangeExpected: true });

    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
  });

  test('a container with overrides stashes them under its Docker id', () => {
    seedContainer(
      createContainerFixture({
        id: 'moved',
        name: 'moved',
        watcher: 'local',
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5 },
      }),
    );

    container.deleteContainer('moved', { identityChangeExpected: true });

    expect(container._getUpdatePolicyRetentionCacheForTests().size).toBe(1);
  });
});

describe('stashed lifecycle timestamps on insert', () => {
  const stashedAt = {
    updateDetectedAt: '2026-01-01T00:00:00.000Z',
    firstSeenAt: '2026-01-01T00:00:01.000Z',
    maturityGatePendingSince: '2026-01-01T00:00:02.000Z',
  };

  function stashPredecessor() {
    seedContainer({
      ...withUpdate({ id: 'old', name: 'svc', watcher: 'local' }),
      ...stashedAt,
    });
    container.deleteContainer('old', { replacementExpected: true });
  }

  test('restores all three timestamps onto a replacement that carries blank ones', () => {
    stashPredecessor();

    const inserted = container.insertContainer(
      withUpdate({
        id: 'new',
        name: 'svc',
        watcher: 'local',
        updateDetectedAt: '',
        firstSeenAt: '',
        maturityGatePendingSince: '',
      }),
    );

    expect(inserted).toMatchObject(stashedAt);
  });

  test('a rejected insert leaves the stash intact for the next valid insert', () => {
    stashPredecessor();
    const stashRecords = updateLifecycleCacheStore.listRecords().length;
    const rejected = {
      ...withUpdate({ id: 'new', name: 'svc', watcher: 'local' }),
      details: { ports: [], volumes: [] },
    };

    expect(() => container.insertContainer(rejected)).toThrow('"details.env"');

    expect(container._getUpdateLifecycleCacheForTests().size).toBe(1);
    expect(updateLifecycleCacheStore.listRecords()).toHaveLength(stashRecords);
    const inserted = container.insertContainer(
      withUpdate({ id: 'new', name: 'svc', watcher: 'local' }),
    );
    expect(inserted).toMatchObject(stashedAt);
    expect(container._getUpdateLifecycleCacheForTests().size).toBe(0);
  });

  test('a rejected insert leaves the cached security state for the next valid insert', () => {
    const security = {
      scan: {
        scanner: 'trivy',
        image: 'registry/image:1.2.3',
        scannedAt: NOW.toISOString(),
        status: 'passed',
        blockSeverities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [],
      },
    };
    container.cacheSecurityState('local', 'svc', security);
    try {
      expect(() =>
        container.insertContainer({
          ...createContainerFixture({ id: 'new', name: 'svc', watcher: 'local' }),
          details: { ports: [], volumes: [] },
        }),
      ).toThrow('"details.env"');

      expect(container.getCachedSecurityState('local', 'svc')).toEqual(security);
      const inserted = container.insertContainer(
        createContainerFixture({ id: 'new', name: 'svc', watcher: 'local' }),
      );
      expect(inserted.security).toEqual(security);
      expect(container.getCachedSecurityState('local', 'svc')).toBeUndefined();
    } finally {
      container.clearAllCachedSecurityState();
    }
  });

  test('keeps the timestamps a replacement already carries', () => {
    stashPredecessor();
    const own = {
      updateDetectedAt: '2026-02-01T00:00:00.000Z',
      firstSeenAt: '2026-02-01T00:00:01.000Z',
      maturityGatePendingSince: '2026-02-01T00:00:02.000Z',
    };

    const inserted = container.insertContainer(
      withUpdate({ id: 'new', name: 'svc', watcher: 'local', ...own }),
    );

    expect(inserted).toMatchObject(own);
  });

  test('does not restore from a stash that expires exactly now', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    stashPredecessor();
    vi.setSystemTime(NOW.getTime() + container.UPDATE_LIFECYCLE_CACHE_TTL_MS);

    const inserted = container.insertContainer(
      withUpdate({ id: 'new', name: 'svc', watcher: 'local' }),
    );

    expect(inserted.updateDetectedAt).toBe(
      new Date(NOW.getTime() + container.UPDATE_LIFECYCLE_CACHE_TTL_MS).toISOString(),
    );
    expect(container._getUpdateLifecycleCacheForTests().size).toBe(0);
    expect(updateLifecycleCacheStore.listRecords()).toEqual([]);
  });

  test('restores from a stash that is still one millisecond from expiring', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    stashPredecessor();
    vi.setSystemTime(NOW.getTime() + container.UPDATE_LIFECYCLE_CACHE_TTL_MS - 1);

    const inserted = container.insertContainer(
      withUpdate({ id: 'new', name: 'svc', watcher: 'local' }),
    );

    expect(inserted.updateDetectedAt).toBe(stashedAt.updateDetectedAt);
  });
});

describe('superseded predecessor cleanup on insert', () => {
  test('only the predecessor superseded by the inserted replacement is removed', () => {
    seedContainer(createContainerFixture({ id: 'old-a', name: 'old-a' }));
    seedContainer(createContainerFixture({ id: 'old-b', name: 'old-b' }));
    seedContainer(createContainerFixture({ id: 'anchor', name: 'anchor' }));
    container.deleteContainer('old-a', {
      replacementExpected: true,
      supersededByContainerId: 'rep-a',
    });
    container.deleteContainer('old-b', {
      replacementExpected: true,
      supersededByContainerId: 'rep-b',
    });
    // Both predecessors were listed again after their rows were removed.
    seedContainer(createContainerFixture({ id: 'old-a', name: 'old-a' }));
    seedContainer(createContainerFixture({ id: 'old-b', name: 'old-b' }));
    const removed = vi.spyOn(event, 'emitContainerRemoved');
    removed.mockClear();

    container.insertContainer(createContainerFixture({ id: 'rep-a', name: 'replacement-a' }));

    expect(container.getContainerRaw('old-a')).toBeUndefined();
    expect(container.getContainerRaw('old-b')).toBeDefined();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith(expect.objectContaining({ id: 'old-a' }));
  });
});

describe('group layer detection on stored records', () => {
  const COMPOSE_PAYMENTS = { 'com.docker.compose.project': 'payments' };

  function memberWithDeletedPolicy() {
    const policy = groupPolicy.insertGroupPolicy(
      'payments',
      { updatePolicy: { maturityMode: 'mature' } },
      'user:admin',
    );
    container.insertContainer(
      createContainerFixture({
        id: 'member',
        name: 'member',
        watcher: 'local',
        labels: COMPOSE_PAYMENTS,
      }) as unknown as Container,
    );
    groupPolicy.deleteGroupPolicy(policy.id, 1);
  }

  test('a leftover snapshot alone is enough to rewrite the record', () => {
    memberWithDeletedPolicy();
    db.prepare("UPDATE containers SET update_policy_sources = '{}' WHERE id = 'member'").run();

    expect(container.reconcileGroupPolicySnapshots()).toBe(1);
    expect(column('member', 'group_policy')).toBeNull();
  });

  test('a leftover group source alone is enough to rewrite the record', () => {
    memberWithDeletedPolicy();
    db.prepare('UPDATE containers SET group_policy = NULL WHERE id = ?').run('member');
    expect(JSON.parse(String(column('member', 'update_policy_sources')))).toEqual({
      maturityMode: 'group',
    });

    expect(container.reconcileGroupPolicySnapshots()).toBe(1);
    expect(column('member', 'update_policy_sources')).toBe('{}');
  });
});

describe('group policy lookups', () => {
  test('a container that belongs to no group never consults the group policy store', () => {
    const lookup = vi.spyOn(groupPolicy, 'getGroupPolicyForGroup');
    try {
      container.insertContainer(createContainerFixture({ id: 'solo', name: 'solo', labels: {} }));

      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });
});

describe('declared label-owned patches only touch the patched fields', () => {
  test('patching one declared field keeps the other declared values', () => {
    container.insertContainer(
      createContainerFixture({
        id: 'web-1',
        name: 'web',
        watcher: 'local',
        displayName: 'Sonarr',
        labels: { 'dd.display.name': 'Sonarr' },
      }) as unknown as Container,
    );
    container.mutateLabelOverrides(
      { name: 'web', watcher: 'local', agent: undefined, labels: {} },
      [{ field: 'displayName', op: 'set', value: 'TV' }],
      'user:admin',
    );
    expect(container.getContainerRaw('web-1')?.labelOwned?.declared.displayName).toBe('Sonarr');

    container.updateContainerFields('web-1', { displayIcon: 'sh:web' }, undefined, {
      labelOwned: 'declared',
    });

    const after = container.getContainerRaw('web-1');
    expect(after?.labelOwned?.declared).toMatchObject({
      displayName: 'Sonarr',
      displayIcon: 'sh:web',
    });
    expect(after?.displayName).toBe('TV');
  });
});

describe('stored security hash', () => {
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
  const scan = {
    scanner: 'trivy',
    image: 'img',
    scannedAt: '2026-01-01T00:00:00.000Z',
    status: 'passed',
    blockSeverities: ['HIGH', 'CRITICAL'],
    blockingCount: 0,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    vulnerabilities: [],
  };

  test('a container with no security hashes the undefined sentinel', () => {
    container.insertContainer(createContainerFixture({ id: 'bare' }));

    expect(column('bare', 'security_state_hash')).toBe(sha256('__undefined__'));
  });

  test('the hash is the sha256 of the key-sorted serialization, whatever the key order', () => {
    const reordered = {
      vulnerabilities: scan.vulnerabilities,
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      blockingCount: 0,
      blockSeverities: scan.blockSeverities,
      status: 'passed',
      scannedAt: scan.scannedAt,
      image: 'img',
      scanner: 'trivy',
    };
    container.insertContainer(createContainerFixture({ id: 'one', security: { scan } }));
    container.insertContainer(createContainerFixture({ id: 'two', security: { scan: reordered } }));

    const expected = sha256(
      JSON.stringify({
        scan: {
          blockSeverities: ['HIGH', 'CRITICAL'],
          blockingCount: 0,
          image: 'img',
          scannedAt: scan.scannedAt,
          scanner: 'trivy',
          status: 'passed',
          summary: { critical: 0, high: 0, low: 0, medium: 0, unknown: 0 },
          vulnerabilities: [],
        },
      }),
    );
    expect(column('one', 'security_state_hash')).toBe(expected);
    expect(column('two', 'security_state_hash')).toBe(expected);
  });
});

describe('blank timestamps on an insert that matches a stashed lifecycle entry', () => {
  const detectedAt = '2026-01-01T00:00:00.000Z';

  function stashWithOnlyUpdateDetectedAt(withResult: boolean) {
    seedContainer({
      ...createContainerFixture({
        id: 'old',
        name: 'svc',
        watcher: 'local',
        ...(withResult ? { result: { tag: '2.0.0' } } : { result: undefined }),
      }),
      ...(withResult
        ? { image: { ...createContainerFixture().image, tag: { value: '1.0.0' } } }
        : {}),
      updateDetectedAt: detectedAt,
    });
    container.deleteContainer('old', { replacementExpected: true });
    expect(container._getUpdateLifecycleCacheForTests().size).toBe(1);
  }

  const replacement = (overrides: Record<string, unknown>) => ({
    ...withUpdate({ id: 'new', name: 'svc', watcher: 'local' }),
    ...overrides,
  });

  test('a blank firstSeenAt stays blank, and is rejected, when the stash recorded none', () => {
    stashWithOnlyUpdateDetectedAt(true);

    expect(() =>
      container.insertContainer(replacement({ updateDetectedAt: '', firstSeenAt: '' })),
    ).toThrow('"firstSeenAt"');
  });

  test('a blank maturityGatePendingSince stays blank, and is rejected, when the stash recorded none', () => {
    stashWithOnlyUpdateDetectedAt(true);

    expect(() =>
      container.insertContainer(
        replacement({ updateDetectedAt: '', maturityGatePendingSince: '' }),
      ),
    ).toThrow('"maturityGatePendingSince"');
  });

  test('a record with no raw update takes nothing from the stash, so a blank timestamp is rejected', () => {
    stashWithOnlyUpdateDetectedAt(false);

    expect(() =>
      container.insertContainer(
        createContainerFixture({
          id: 'new',
          name: 'svc',
          watcher: 'local',
          result: undefined,
          updateDetectedAt: '',
        }),
      ),
    ).toThrow('"updateDetectedAt"');
  });
});

describe('the security state cache on an insert with an empty agent', () => {
  test('an empty agent is not agent-owned, so the cached security state still lands on the record', () => {
    const security = {
      scan: {
        scanner: 'trivy',
        image: 'registry/image:1.2.3',
        scannedAt: NOW.toISOString(),
        status: 'passed',
        blockSeverities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [],
      },
    };
    container.cacheSecurityState('local', 'svc', security);
    try {
      const incoming = createContainerFixture({
        id: 'new',
        name: 'svc',
        watcher: 'local',
        agent: '',
      });

      // The schema rejects an empty agent, but only after the cache has been read.
      expect(() => container.insertContainer(incoming)).toThrow('"agent"');

      expect(incoming.security).toEqual(security);
      expect(container.getCachedSecurityState('local', 'svc')).toEqual(security);
    } finally {
      container.clearAllCachedSecurityState();
    }
  });

  test('an agent-owned record never reads the cached security state', () => {
    const security = { scan: { scanner: 'trivy' } };
    container.cacheSecurityState('local', 'svc', security);
    try {
      const incoming = createContainerFixture({
        id: 'new',
        name: 'svc',
        watcher: 'local',
        agent: 'edge',
      });

      container.insertContainer(incoming);

      expect(incoming.security).not.toEqual(security);
      expect(container.getCachedSecurityState('local', 'svc')).toEqual(security);
    } finally {
      container.clearAllCachedSecurityState();
    }
  });
});
