/**
 * Mutation-testing pins for the migration list and runner: what each early migration
 * actually creates, the bookkeeping notes, version ordering and the too-new guard message.
 */
import { createMemoryDatabase } from '../../test/sqlite-db.js';
import type { Database } from './driver.js';
import {
  assertSchemaSupported,
  getAppliedSchemaVersions,
  MIGRATIONS,
  type Migration,
  migrate,
  StoreSchemaTooNewError,
} from './migrations.js';

const { logMock, childArgs } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  childArgs: [] as unknown[],
}));

vi.mock('../../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      childArgs.push(bindings);
      return logMock;
    },
  },
}));

const loggerBindingsAtImport = [...childArgs];

interface ColumnInfo {
  type: string;
  notnull: number;
  dflt_value: string | null;
}

function columns(db: Database, table: string): Record<string, ColumnInfo> {
  const rows = db
    .prepare(`SELECT name, type, "notnull", dflt_value FROM pragma_table_info('${table}')`)
    .all();
  return Object.fromEntries(
    rows.map((row) => [
      String(row.name),
      {
        type: String(row.type),
        notnull: Number(row.notnull),
        dflt_value: row.dflt_value as string | null,
      },
    ]),
  );
}

function indexSql(db: Database, name: string): string | undefined {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?")
    .get(name);
  return row === undefined ? undefined : String(row.sql);
}

function createTable(version: number): Migration {
  return {
    version,
    note: `table ${version}`,
    sql: `CREATE TABLE t${version} (id INTEGER PRIMARY KEY) STRICT;`,
  };
}

describe('store/db/migrations mutation pins', () => {
  let db: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMemoryDatabase();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  test('logs under the store.db component', () => {
    expect(loggerBindingsAtImport.length).toBeGreaterThan(0);
    for (const bindings of loggerBindingsAtImport) {
      expect(bindings).toEqual({ component: 'store.db' });
    }
  });

  describe('shipped list', () => {
    test('versions are unique, strictly increasing and gapless from 1', () => {
      // 26 is held for image builds, which lands alongside; drop this once both are in.
      const reserved = [26];
      const expected = Array.from(
        { length: MIGRATIONS.length + reserved.length },
        (_unused, index) => index + 1,
      ).filter((version) => !reserved.includes(version));
      expect(MIGRATIONS.map((migration) => migration.version)).toEqual(expected);
    });

    test('every migration carries a note and SQL, and records exactly that note', () => {
      for (const migration of MIGRATIONS) {
        expect(migration.note.trim()).not.toBe('');
        expect(migration.sql.trim()).not.toBe('');
      }
      migrate(db);
      const recorded = db
        .prepare('SELECT version, note FROM schema_migrations ORDER BY version')
        .all();
      expect(recorded).toEqual(
        MIGRATIONS.map((migration) => ({ version: migration.version, note: migration.note })),
      );
    });

    test('logs one line per applied migration with its version and note', () => {
      migrate(db);
      expect(logMock.info.mock.calls.map((call) => call[0])).toEqual(
        MIGRATIONS.map(
          (migration) => `Applied store schema migration ${migration.version} (${migration.note})`,
        ),
      );
    });

    test('every migration shares one applied_at timestamp from the single run', () => {
      migrate(db);
      const stamps = db.prepare('SELECT DISTINCT applied_at FROM schema_migrations').all();
      expect(stamps).toHaveLength(1);
    });
  });

  describe('what the early migrations create', () => {
    beforeEach(() => {
      migrate(db);
    });

    test('2 indexes approvals.operation_id', () => {
      expect(indexSql(db, 'approvals_operation_id')).toBe(
        'CREATE INDEX approvals_operation_id ON approvals(operation_id)',
      );
    });

    test('3 adds refresh_order NOT NULL DEFAULT 0 to both caches', () => {
      for (const table of ['update_lifecycle_cache', 'update_policy_retention_cache']) {
        expect(columns(db, table).refresh_order).toEqual({
          type: 'INTEGER',
          notnull: 1,
          dflt_value: '0',
        });
      }
    });

    test('4 adds the nullable source_repo and current_release_notes text columns', () => {
      const containers = columns(db, 'containers');
      expect(containers.source_repo).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
      expect(containers.current_release_notes).toEqual({
        type: 'TEXT',
        notnull: 0,
        dflt_value: null,
      });
    });

    test('5 adds the nullable container_name to the retention cache only', () => {
      expect(columns(db, 'update_policy_retention_cache').container_name).toEqual({
        type: 'TEXT',
        notnull: 0,
        dflt_value: null,
      });
      expect(columns(db, 'update_lifecycle_cache').container_name).toBeUndefined();
    });

    test('6 indexes containers by watcher and COALESCE(agent)', () => {
      expect(indexSql(db, 'containers_watcher_agent')).toBe(
        "CREATE INDEX containers_watcher_agent ON containers(watcher, COALESCE(agent, ''))",
      );
    });

    test('7 adds the nullable dependency_config column', () => {
      expect(columns(db, 'containers').dependency_config).toEqual({
        type: 'TEXT',
        notnull: 0,
        dflt_value: null,
      });
    });

    test('8 and 9 add the group_policy and label_owned snapshot columns', () => {
      const containers = columns(db, 'containers');
      expect(containers.group_policy).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
      expect(containers.label_owned).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
      expect(indexSql(db, 'container_label_overrides_watcher_agent')).toBe(
        'CREATE INDEX container_label_overrides_watcher_agent ON container_label_overrides(watcher, agent)',
      );
    });

    test('14 adds the rotation columns, their check and the partial unique pending-rotation index', () => {
      const keys = columns(db, 'agent_keys');
      expect(keys.rotation_parent_id.notnull).toBe(0);
      expect(keys.rotation_agent_name.notnull).toBe(0);
      expect(indexSql(db, 'agent_keys_pending_rotation')).toContain(
        'WHERE rotation_parent_id IS NOT NULL AND revoked_at IS NULL',
      );

      const insert = db.prepare(
        'INSERT INTO agent_keys (key_id, pubkey, label, created_at, rotation_parent_id, rotation_agent_name) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insert.run('parent', 'pk', 'p', 'now', null, null);
      // Half-set rotation columns violate the check.
      expect(() => insert.run('half', 'pk', 'h', 'now', 'parent', null)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      insert.run('child-a', 'pk', 'a', 'now', 'parent', 'edge');
      // A second pending replacement for the same parent collides on the partial unique index.
      expect(() => insert.run('child-b', 'pk', 'b', 'now', 'parent', 'edge')).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
      // A parent that does not exist violates the foreign key.
      expect(() => insert.run('orphan', 'pk', 'o', 'now', 'ghost', 'edge')).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
      );
    });

    test('16 and 17 index new_container_id and default ui_preferences.revision to 1', () => {
      expect(indexSql(db, 'update_operations_new_container_id')).toBe(
        'CREATE INDEX update_operations_new_container_id ON update_operations(new_container_id)',
      );
      expect(columns(db, 'ui_preferences').revision).toEqual({
        type: 'INTEGER',
        notnull: 1,
        dflt_value: '1',
      });
    });
  });

  describe('runner ordering', () => {
    test('applies out-of-order versions numerically, not as strings', () => {
      const list = [createTable(10), createTable(2), createTable(9), createTable(1)];
      expect(migrate(db, list)).toEqual([1, 2, 9, 10]);
    });

    test('applies an ascending list in ascending order, not reversed', () => {
      const list = [createTable(1), createTable(2), createTable(3)];
      expect(migrate(db, list)).toEqual([1, 2, 3]);
    });

    test('a later migration that depends on an earlier one works even when listed first', () => {
      const list: Migration[] = [
        { version: 2, note: 'alter', sql: 'ALTER TABLE base ADD COLUMN extra TEXT;' },
        { version: 1, note: 'base', sql: 'CREATE TABLE base (id INTEGER PRIMARY KEY) STRICT;' },
      ];
      expect(migrate(db, list)).toEqual([1, 2]);
      expect(columns(db, 'base').extra).toBeDefined();
    });

    test('sorts a copy: the caller list keeps its order', () => {
      const list = [createTable(3), createTable(1), createTable(2)];
      migrate(db, list);
      expect(list.map((migration) => migration.version)).toEqual([3, 1, 2]);
    });

    test('a frozen list is accepted', () => {
      const list = Object.freeze([createTable(2), createTable(1)]);
      expect(migrate(db, list)).toEqual([1, 2]);
    });

    test('an up-to-date database opens no transaction and runs no migration SQL', () => {
      migrate(db, [createTable(1)]);
      logMock.info.mockClear();
      const exec = vi.spyOn(db, 'exec');
      const transaction = vi.spyOn(db, 'transaction');
      expect(migrate(db, [createTable(1)])).toEqual([]);
      expect(transaction).not.toHaveBeenCalled();
      expect(exec.mock.calls.map((call) => String(call[0]))).not.toContain('BEGIN IMMEDIATE');
      expect(logMock.info).not.toHaveBeenCalled();
    });

    test('an empty list is a no-op that opens no transaction', () => {
      const transaction = vi.spyOn(db, 'transaction');
      expect(migrate(db, [])).toEqual([]);
      expect(transaction).not.toHaveBeenCalled();
    });

    test('applies a whole run in one transaction and rolls the lot back when a later one fails', () => {
      const failing: Migration = {
        version: 3,
        note: 'broken',
        sql: 'ALTER TABLE nope ADD COLUMN x TEXT;',
      };
      expect(() => migrate(db, [createTable(1), createTable(2), failing])).toThrow(/no such table/);
      expect(getAppliedSchemaVersions(db)).toEqual([]);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('t1', 't2')").get(),
      ).toEqual({ n: 0 });
      expect(db.isTransaction).toBe(false);
      // The same list minus the broken one now applies cleanly, exactly once.
      expect(migrate(db, [createTable(1), createTable(2)])).toEqual([1, 2]);
      expect(migrate(db, [createTable(1), createTable(2)])).toEqual([]);
    });

    test('a failure leaves earlier committed runs untouched', () => {
      migrate(db, [createTable(1)]);
      expect(() =>
        migrate(db, [createTable(1), { version: 2, note: 'broken', sql: 'CREATE TABLE ; ;' }]),
      ).toThrow();
      expect(getAppliedSchemaVersions(db)).toEqual([1]);
    });
  });

  describe('too-new guard message', () => {
    test('without a location the message has no "at" clause, and carries the full restore guidance', () => {
      const error = new StoreSchemaTooNewError(9, 5);
      expect(error.name).toBe('StoreSchemaTooNewError');
      expect(error.message).toBe(
        'The store database was migrated by a newer Drydock build: its schema is at version 9, but this build only supports up to version 5. ' +
          'Refusing to start so this older build cannot corrupt it. ' +
          'Start a Drydock build at least as new as the one that last ran, or stop Drydock and restore the snapshot taken before that migration ' +
          '(the dd.sqlite.pre-migration-* file next to the database, or a backup of the store directory), deleting any -wal and -shm files beside the restored database.',
      );
    });

    test('with a location the message names it', () => {
      expect(new StoreSchemaTooNewError(9, 5, '/store/dd.sqlite').message).toContain(
        'The store database at /store/dd.sqlite was migrated by a newer Drydock build',
      );
    });

    test('assertSchemaSupported passes the location through to the error', () => {
      migrate(db, [createTable(1), createTable(2)]);
      expect(() => assertSchemaSupported(db, [createTable(1)], '/data/dd.sqlite')).toThrow(
        /at \/data\/dd\.sqlite/,
      );
    });

    test('a database exactly at the supported version is accepted', () => {
      migrate(db, [createTable(1), createTable(2)]);
      expect(assertSchemaSupported(db, [createTable(1), createTable(2)])).toEqual([1, 2]);
    });
  });
});
