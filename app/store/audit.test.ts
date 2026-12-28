import { ddEnvVars } from '../configuration/index.js';
import { daysToMs } from '../model/maturity-policy.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as audit from './audit.js';
import { getAuditActorRole, runWithAuditActor, runWithAuditRequestScope } from './audit-actor.js';
import type { Database } from './db/driver.js';

const { logMock } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../log/index.js', () => ({
  default: { child: () => logMock },
}));

let db: Database;

beforeEach(() => {
  db = createMigratedMemoryDatabase();
  audit.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('createCollections', () => {
  test('wires the store to the given database and prunes stale entries on init', () => {
    db.prepare(
      `INSERT INTO audit (id, timestamp, timestamp_ms, action, container_name, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'stale',
      new Date(0).toISOString(),
      Date.now() - daysToMs(100),
      'update-available',
      'old',
      'info',
    );

    audit.createCollections(db);

    expect(audit.getAuditEntries().total).toBe(0);
  });

  test('tolerates a timer handle without unref support', () => {
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue(0 as unknown as NodeJS.Timeout);

    try {
      expect(() => audit.createCollections(db)).not.toThrow();
      expect(setIntervalSpy).toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });
});

describe('insertAudit', () => {
  test('inserts an entry and returns it with id', () => {
    const result = audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);
    expect(result.id).toBeDefined();
    expect(result.timestamp).toBeDefined();
    expect(result.action).toBe('update-available');
    expect(result.containerName).toBe('nginx');
  });

  test('preserves a provided id', () => {
    const result = audit.insertAudit({
      id: 'custom-id',
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
    } as never);
    expect(result.id).toBe('custom-id');
  });

  test('round-trips every optional field through getAuditEntries', () => {
    const inserted = audit.insertAudit({
      id: 'full-entry',
      action: 'update-applied',
      containerName: 'web',
      containerIdentityKey: 'watcher-web',
      containerImage: 'library/web',
      fromVersion: 'one',
      toVersion: 'two',
      updateKind: 'tag',
      semverDiff: 'minor',
      triggerName: 'docker.default',
      status: 'success',
      details: 'plain details text',
    } as never);

    const result = audit.getAuditEntries({ container: 'web' });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toEqual({
      id: inserted.id,
      timestamp: inserted.timestamp,
      action: 'update-applied',
      containerName: 'web',
      containerIdentityKey: 'watcher-web',
      containerImage: 'library/web',
      fromVersion: 'one',
      toVersion: 'two',
      updateKind: 'tag',
      semverDiff: 'minor',
      triggerName: 'docker.default',
      status: 'success',
      details: 'plain details text',
    });
  });

  test('pre-parses and stores timestampMs for indexed date queries', () => {
    const timestamp = '2024-06-01T12:34:56.000Z';
    const result = audit.insertAudit({
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
      timestamp,
    } as never);

    const stored = db.prepare('SELECT timestamp_ms FROM audit WHERE id = ?').get(result.id);
    expect(stored?.timestamp_ms).toBe(new Date(timestamp).getTime());
  });

  test('falls back to a zero timestampMs when the provided timestamp does not parse', () => {
    const result = audit.insertAudit({
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
      timestamp: 'not-a-date',
    } as never);

    const stored = db.prepare('SELECT timestamp_ms FROM audit WHERE id = ?').get(result.id);
    expect(stored?.timestamp_ms).toBe(0);
  });

  test('prunes entries older than the retention window after enough inserts', () => {
    const oldDate = new Date(Date.now() - daysToMs(100)).toISOString();

    audit.insertAudit({
      action: 'update-available',
      containerName: 'old',
      status: 'info',
      timestamp: oldDate,
    } as never);

    for (let i = 0; i < 99; i++) {
      audit.insertAudit({
        action: 'update-applied',
        containerName: `recent-${i}`,
        status: 'success',
      } as never);
    }

    expect(audit.getAuditEntries({ container: 'old' }).total).toBe(0);
  });

  test('periodically prunes stale entries even with low insert volume', () => {
    vi.useFakeTimers();
    try {
      audit.createCollections(db);
      const oldDate = new Date(Date.now() - daysToMs(100)).toISOString();

      audit.insertAudit({
        action: 'update-available',
        containerName: 'old',
        status: 'info',
        timestamp: oldDate,
      } as never);
      audit.insertAudit({
        action: 'update-applied',
        containerName: 'recent',
        status: 'success',
      } as never);

      expect(audit.getAuditEntries({ container: 'old' }).total).toBe(1);

      vi.advanceTimersByTime(daysToMs(1));

      expect(audit.getAuditEntries({ container: 'old' }).total).toBe(0);
      expect(audit.getAuditEntries({ container: 'recent' }).total).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('returns a normalized entry without persisting when the store is not initialized', async () => {
    vi.resetModules();
    const freshAudit = await import('./audit.js');

    const result = freshAudit.insertAudit({
      action: 'update-applied',
      containerName: 'standalone',
      status: 'success',
    } as never);

    expect(result.id).toBeDefined();
    expect(result.timestamp).toBeDefined();
    expect(result.containerName).toBe('standalone');
  });
});

describe('getAuditEntries', () => {
  test('returns all entries', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
    } as never);

    const result = audit.getAuditEntries();
    expect(result.total).toBe(2);
    expect(result.entries).toHaveLength(2);
  });

  test('filters by action', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
    } as never);

    const result = audit.getAuditEntries({ action: 'update-applied' });
    expect(result.total).toBe(1);
    expect(result.entries[0].containerName).toBe('redis');
  });

  test('filters by multiple actions', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
    } as never);
    audit.insertAudit({
      action: 'container-update',
      containerName: 'postgres',
      status: 'info',
    } as never);
    audit.insertAudit({
      action: 'security-alert',
      containerName: 'mysql',
      status: 'error',
    } as never);

    const result = audit.getAuditEntries({ actions: ['update-available', 'security-alert'] });
    expect(result.total).toBe(2);
    const actionTypes = result.entries.map((e) => e.action);
    expect(actionTypes).toContain('update-available');
    expect(actionTypes).toContain('security-alert');
    expect(actionTypes).not.toContain('container-update');
    expect(actionTypes).not.toContain('update-applied');
  });

  test('dedupes repeated actions in the actions filter to a single placeholder', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
    } as never);

    const prepareSpy = vi.spyOn(db, 'prepare');
    try {
      const repeated = audit.getAuditEntries({
        actions: ['update-available', 'update-available', 'update-available'],
      });
      const single = audit.getAuditEntries({ actions: ['update-available'] });

      expect(repeated).toEqual(single);
      expect(repeated.total).toBe(1);

      const inClausePlaceholderCounts = prepareSpy.mock.calls
        .map(([sql]) => sql as string)
        .map((sql) => /action IN \(([^)]*)\)/.exec(sql))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match) => (match[1].match(/\?/g) ?? []).length);
      expect(inClausePlaceholderCounts.length).toBeGreaterThan(0);
      for (const count of inClausePlaceholderCounts) {
        expect(count).toBe(1);
      }
    } finally {
      prepareSpy.mockRestore();
    }
  });

  test('prefers action over actions when both provided', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'redis',
      status: 'success',
    } as never);
    audit.insertAudit({
      action: 'security-alert',
      containerName: 'mysql',
      status: 'error',
    } as never);

    const result = audit.getAuditEntries({
      action: 'update-available',
      actions: ['update-applied', 'security-alert'],
    });
    expect(result.total).toBe(1);
    expect(result.entries[0].action).toBe('update-available');
  });

  test('filters by container name', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);
    audit.insertAudit({
      action: 'update-available',
      containerName: 'redis',
      status: 'info',
    } as never);

    const result = audit.getAuditEntries({ container: 'nginx' });
    expect(result.total).toBe(1);
    expect(result.entries[0].containerName).toBe('nginx');
  });

  test('supports pagination', () => {
    for (let i = 0; i < 10; i++) {
      audit.insertAudit({
        action: 'update-available',
        containerName: `container-${i}`,
        status: 'info',
        timestamp: new Date(2024, 0, i + 1).toISOString(),
      } as never);
    }

    const page1 = audit.getAuditEntries({ skip: 0, limit: 3 });
    expect(page1.entries).toHaveLength(3);
    expect(page1.total).toBe(10);

    const page2 = audit.getAuditEntries({ skip: 3, limit: 3 });
    expect(page2.entries).toHaveLength(3);
    expect(page2.total).toBe(10);
  });

  test('filters by date range', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'old',
      status: 'info',
      timestamp: '2024-01-01T00:00:00.000Z',
    } as never);
    audit.insertAudit({
      action: 'update-available',
      containerName: 'new',
      status: 'info',
      timestamp: '2024-06-15T00:00:00.000Z',
    } as never);

    const result = audit.getAuditEntries({
      from: '2024-06-01T00:00:00.000Z',
      to: '2024-12-31T00:00:00.000Z',
    });
    expect(result.total).toBe(1);
    expect(result.entries[0].containerName).toBe('new');
  });

  test('excludes entries newer than the upper date bound', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'old',
      status: 'info',
      timestamp: '2024-01-01T00:00:00.000Z',
    } as never);
    audit.insertAudit({
      action: 'update-available',
      containerName: 'new',
      status: 'info',
      timestamp: '2024-06-15T00:00:00.000Z',
    } as never);

    const result = audit.getAuditEntries({ to: '2024-03-01T00:00:00.000Z' });

    expect(result.total).toBe(1);
    expect(result.entries[0].containerName).toBe('old');
  });

  test('returns empty when from/to timestamps are invalid', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);

    expect(audit.getAuditEntries({ from: 'not-a-date' })).toEqual({ entries: [], total: 0 });
    expect(audit.getAuditEntries({ to: 'also-not-a-date' })).toEqual({ entries: [], total: 0 });
  });

  test('a bare to date includes the whole of that day', () => {
    for (const [name, timestamp] of [
      ['before', '2026-11-28T23:59:59.999Z'],
      ['morning', '2026-11-29T00:00:00.000Z'],
      ['night', '2026-11-29T23:59:59.999Z'],
      ['after', '2026-11-30T00:00:00.000Z'],
    ]) {
      audit.insertAudit({
        action: 'update-available',
        containerName: name,
        status: 'info',
        timestamp,
      } as never);
    }

    const result = audit.getAuditEntries({ from: '2026-11-29', to: '2026-11-29' });

    expect(result.entries.map((entry) => entry.containerName).sort()).toEqual(['morning', 'night']);
  });

  test('returns empty when the from bound is after the to bound', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'nginx',
      status: 'info',
    } as never);

    expect(audit.getAuditEntries({ from: '2999-01-02', to: '2999-01-01' })).toEqual({
      entries: [],
      total: 0,
    });
  });

  test('sorts newest first, and preserves insertion order among ties', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'first',
      status: 'info',
      timestamp: '2024-01-01T00:00:00.000Z',
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'second',
      status: 'success',
      timestamp: '2024-06-01T00:00:00.000Z',
    } as never);
    audit.insertAudit({
      action: 'update-failed',
      containerName: 'third',
      status: 'error',
      timestamp: '2024-06-01T00:00:00.000Z',
    } as never);

    const result = audit.getAuditEntries();
    expect(result.entries.map((entry) => entry.containerName)).toEqual([
      'second',
      'third',
      'first',
    ]);
  });

  test('returns empty when the store is not initialized', async () => {
    vi.resetModules();
    const freshAudit = await import('./audit.js');
    expect(freshAudit.getAuditEntries()).toEqual({ entries: [], total: 0 });
  });
});

describe('getRecentEntries', () => {
  test('returns the latest N entries', () => {
    audit.insertAudit({
      action: 'update-available',
      containerName: 'a',
      status: 'info',
      timestamp: '2024-01-01T00:00:00.000Z',
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'b',
      status: 'success',
      timestamp: '2024-06-01T00:00:00.000Z',
    } as never);

    const entries = audit.getRecentEntries(1);
    expect(entries).toHaveLength(1);
    expect(entries[0].containerName).toBe('b');
  });
});

describe('pruneOldEntries', () => {
  test('removes entries older than N days', () => {
    const oldDate = new Date(Date.now() - daysToMs(100)).toISOString();
    const recentDate = new Date().toISOString();

    audit.insertAudit({
      action: 'update-available',
      containerName: 'old',
      status: 'info',
      timestamp: oldDate,
    } as never);
    audit.insertAudit({
      action: 'update-applied',
      containerName: 'recent',
      status: 'success',
      timestamp: recentDate,
    } as never);

    const pruned = audit.pruneOldEntries(30);
    expect(pruned).toBe(1);

    const result = audit.getAuditEntries();
    expect(result.total).toBe(1);
    expect(result.entries[0].containerName).toBe('recent');
  });

  test('returns 0 when the store is not initialized', async () => {
    vi.resetModules();
    const freshAudit = await import('./audit.js');
    expect(freshAudit.pruneOldEntries(30)).toBe(0);
  });
});

describe('actor attribution', () => {
  const insert = (containerName: string, extra: Record<string, unknown> = {}) =>
    audit.insertAudit({
      action: 'update-applied',
      containerName,
      status: 'success',
      ...extra,
    } as never);

  test('stores an explicit actor and reads it back', () => {
    insert('web', { actor: 'alice' });
    expect(audit.getAuditEntries().entries[0].actor).toBe('alice');
  });

  test('takes the actor from the request context when the entry has none', () => {
    runWithAuditActor('bob', () => insert('web'));
    expect(audit.getAuditEntries().entries[0].actor).toBe('bob');
  });

  test('an explicit actor wins over the request context', () => {
    runWithAuditActor('bob', () => insert('web', { actor: 'alice' }));
    expect(audit.getAuditEntries().entries[0].actor).toBe('alice');
  });

  test('takes the actor role from the request context and reads it back', () => {
    runWithAuditActor('bob', () => insert('web'), 'operator');
    expect(audit.getAuditEntries().entries[0].actorRole).toBe('operator');
    expect(db.prepare('SELECT actor_role FROM audit').get()).toEqual({ actor_role: 'operator' });
  });

  test('an explicit actor role wins over the request context', () => {
    runWithAuditActor('bob', () => insert('web', { actorRole: 'viewer' }), 'admin');
    expect(audit.getAuditEntries().entries[0].actorRole).toBe('viewer');
  });

  test('an entry naming its own actor does not inherit the request role', () => {
    runWithAuditActor('bob', () => insert('web', { actor: 'alice' }), 'admin');
    expect(audit.getAuditEntries().entries[0].actorRole).toBeUndefined();
  });

  test('stores no role for a bound actor without one (an API key)', () => {
    runWithAuditActor('api-key:ci', () => insert('web'));
    expect(db.prepare('SELECT actor_role FROM audit').get()).toEqual({ actor_role: null });
    expect(runWithAuditActor('x', () => getAuditActorRole())).toBeUndefined();
  });

  test('takes the OIDC identity id from the request context and reads it back, actor text untouched', () => {
    runWithAuditActor('bob', () => insert('web'), 'operator', 'id-bob');
    const [entry] = audit.getAuditEntries().entries;
    expect(entry.actor).toBe('bob');
    expect(entry.actorIdentityId).toBe('id-bob');
    expect(db.prepare('SELECT actor, actor_identity_id FROM audit').get()).toEqual({
      actor: 'bob',
      actor_identity_id: 'id-bob',
    });
  });

  test('an explicit identity id wins over the request context', () => {
    runWithAuditActor(
      'bob',
      () => insert('web', { actorIdentityId: 'id-explicit' }),
      'admin',
      'id-bob',
    );
    expect(audit.getAuditEntries().entries[0].actorIdentityId).toBe('id-explicit');
  });

  test('an entry naming its own actor does not inherit the request identity id', () => {
    runWithAuditActor('bob', () => insert('web', { actor: 'alice' }), 'admin', 'id-bob');
    expect(audit.getAuditEntries().entries[0].actorIdentityId).toBeUndefined();
  });

  test('stores no identity id for a bound actor without one', () => {
    runWithAuditActor('bob', () => insert('web'), 'operator');
    expect(db.prepare('SELECT actor_identity_id FROM audit').get()).toEqual({
      actor_identity_id: null,
    });
    expect(audit.getAuditEntries().entries[0].actorIdentityId).toBeUndefined();
  });

  test('stores null and omits the actor outside a request', () => {
    const entry = insert('web');
    expect(entry).not.toHaveProperty('actor');
    expect(db.prepare('SELECT actor FROM audit').get()).toEqual({ actor: null });
    expect(audit.getAuditEntries().entries[0].actor).toBeUndefined();
  });

  test('filters by exact actor', () => {
    insert('a', { actor: 'alice' });
    insert('b', { actor: 'alice smith' });
    insert('c', { actor: 'bob' });
    insert('d');

    const result = audit.getAuditEntries({ actor: 'alice' });
    expect(result.total).toBe(1);
    expect(result.entries.map((entry) => entry.containerName)).toEqual(['a']);
  });

  test('actor=system matches rows with no actor and the literal system actor', () => {
    insert('a', { actor: 'alice' });
    insert('b');
    insert('c', { actor: 'system' });

    const result = audit.getAuditEntries({ actor: 'system' });
    expect(result.entries.map((entry) => entry.containerName).sort()).toEqual(['b', 'c']);
  });

  test('treats an actor containing SQL wildcards or quotes as a literal', () => {
    insert('a', { actor: "o'brien" });
    insert('b', { actor: 'alice' });

    expect(audit.getAuditEntries({ actor: "o'brien" }).total).toBe(1);
    expect(audit.getAuditEntries({ actor: '%' }).total).toBe(0);
  });
});

describe('retention configuration', () => {
  const insertAged = (id: string, ageDays: number) =>
    db
      .prepare(
        `INSERT INTO audit (id, timestamp, timestamp_ms, action, container_name, status)
         VALUES (?, ?, ?, 'update-applied', ?, 'success')`,
      )
      .run(id, new Date().toISOString(), Date.now() - daysToMs(ageDays), id);

  afterEach(() => {
    delete ddEnvVars.DD_AUDIT_RETENTION_DAYS;
  });

  test('defaults to 30 days when unset', () => {
    insertAged('day-29', 29);
    insertAged('day-31', 31);
    audit.createCollections(db);
    expect(audit.getAuditEntries().entries.map((entry) => entry.id)).toEqual(['day-29']);
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('defaults to 30 days when blank', () => {
    ddEnvVars.DD_AUDIT_RETENTION_DAYS = '   ';
    insertAged('day-31', 31);
    audit.createCollections(db);
    expect(audit.getAuditEntries().total).toBe(0);
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('keeps rows for a longer configured window', () => {
    ddEnvVars.DD_AUDIT_RETENTION_DAYS = '90';
    insertAged('day-60', 60);
    insertAged('day-100', 100);
    audit.createCollections(db);
    expect(audit.getAuditEntries().entries.map((entry) => entry.id)).toEqual(['day-60']);
  });

  test('prunes sooner for a shorter configured window, including on the periodic timer', () => {
    vi.useFakeTimers();
    try {
      ddEnvVars.DD_AUDIT_RETENTION_DAYS = '7';
      audit.createCollections(db);
      insertAged('day-10', 10);
      insertAged('day-3', 3);
      vi.advanceTimersByTime(60 * 60 * 1000);
      expect(audit.getAuditEntries().entries.map((entry) => entry.id)).toEqual(['day-3']);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(['0', '-5', 'abc', '1.5', '7d', '3651', '99999999999999999999'])(
    'falls back to 30 days and warns for invalid value %s',
    (value) => {
      ddEnvVars.DD_AUDIT_RETENTION_DAYS = value;
      insertAged('day-29', 29);
      insertAged('day-31', 31);
      audit.createCollections(db);
      expect(audit.getAuditEntries().entries.map((entry) => entry.id)).toEqual(['day-29']);
      expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining('DD_AUDIT_RETENTION_DAYS'));
    },
  );

  test('accepts the 3650 day maximum', () => {
    ddEnvVars.DD_AUDIT_RETENTION_DAYS = '3650';
    insertAged('day-1000', 1000);
    audit.createCollections(db);
    expect(audit.getAuditEntries().total).toBe(1);
  });
});

describe('request scope', () => {
  test('counts only error rows written while a request is being served', () => {
    const scope = { errorRows: 0 };
    runWithAuditRequestScope(scope, () => {
      audit.insertAudit({ action: 'rollback', containerName: 'a', status: 'success' } as never);
      expect(scope.errorRows).toBe(0);
      audit.insertAudit({ action: 'update-failed', containerName: 'a', status: 'error' } as never);
    });
    expect(scope.errorRows).toBe(1);
  });

  test('an error row outside any request is stored without a scope to count on', () => {
    expect(() =>
      audit.insertAudit({ action: 'update-failed', containerName: 'a', status: 'error' } as never),
    ).not.toThrow();
    expect(audit.getAuditEntries().total).toBe(1);
  });
});

describe('runOutsideAuditActor', () => {
  test('hides the bound actor from the callback and from timers it arms, and restores it after', async () => {
    const { getAuditActor, runOutsideAuditActor, runWithAuditActor } = await import(
      './audit-actor.js'
    );
    let inside: string | undefined = 'unset';
    let timer: string | undefined = 'unset';
    let after: string | undefined;
    await runWithAuditActor('admin', async () => {
      await new Promise<void>((resolve) => {
        runOutsideAuditActor(() => {
          inside = getAuditActor();
          setTimeout(() => {
            timer = getAuditActor();
            resolve();
          }, 0);
        });
      });
      after = getAuditActor();
    });
    expect(inside).toBeUndefined();
    expect(timer).toBeUndefined();
    expect(after).toBe('admin');
  });
});
