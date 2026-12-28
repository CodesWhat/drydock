/**
 * Mutation-testing pins for the schema DDL: the table lists, every index, the NOT NULL and
 * default decisions, CHECK constraints and cascades that the store relies on.
 */
import { createMemoryDatabase, createMigratedMemoryDatabase } from '../../test/sqlite-db.js';
import type { Database } from './driver.js';
import {
  AGENT_ENROLLMENT_CODES_SQL,
  API_KEY_REVOCATION_AUDIT_SQL,
  AUDIT_ACTOR_ROLE_SQL,
  AUDIT_ACTOR_SQL,
  CHANNEL_DIGEST_HISTORY_SQL,
  INITIAL_SCHEMA_SQL,
  INITIAL_SCHEMA_TABLES,
  SCHEMA_MIGRATIONS_TABLE_SQL,
  TOTP_ENROLLMENT_FAILURES_SQL,
  TOTP_SUBJECT_STATE_SQL,
  TOTP_SUBJECT_USERNAME_SQL,
  TOTP_TABLES,
  TOTP_TABLES_SQL,
  USERS_SQL,
} from './schema.js';

vi.mock('../../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

function tableNames(db: Database): string[] {
  return db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row.name))
    .sort();
}

function indexRows(db: Database): Array<{ name: string; tbl: string; sql: string }> {
  return db
    .prepare(
      "SELECT name, tbl_name AS tbl, sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    )
    .all() as Array<{ name: string; tbl: string; sql: string }>;
}

function column(db: Database, table: string, name: string) {
  const row = db
    .prepare(
      'SELECT type, "notnull" AS not_null, dflt_value AS dflt, pk FROM pragma_table_info(?) WHERE name = ?',
    )
    .get(table, name);
  return row === undefined
    ? undefined
    : { type: String(row.type), notnull: Number(row.not_null), dflt: row.dflt, pk: Number(row.pk) };
}

describe('store/db/schema mutation pins', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
  });

  afterEach(() => {
    db.close();
  });

  describe('table lists', () => {
    test('INITIAL_SCHEMA_TABLES is exactly what the initial SQL creates', () => {
      const initialOnly = createMemoryDatabase();
      try {
        initialOnly.exec(INITIAL_SCHEMA_SQL);
        expect(tableNames(initialOnly)).toEqual([...INITIAL_SCHEMA_TABLES].sort());
      } finally {
        initialOnly.close();
      }
    });

    test('TOTP_TABLES is exactly what the TOTP SQL creates', () => {
      const totpOnly = createMemoryDatabase();
      try {
        totpOnly.exec(TOTP_TABLES_SQL);
        expect(tableNames(totpOnly)).toEqual([...TOTP_TABLES].sort());
      } finally {
        totpOnly.close();
      }
    });

    test('the initial SQL joins its sections so every statement is terminated', () => {
      const initialOnly = createMemoryDatabase();
      try {
        expect(() => initialOnly.exec(INITIAL_SCHEMA_SQL)).not.toThrow();
        expect(INITIAL_SCHEMA_SQL.trim().endsWith(';')).toBe(true);
      } finally {
        initialOnly.close();
      }
    });

    test('each later-migration SQL constant is non-empty and strict', () => {
      for (const sql of [
        SCHEMA_MIGRATIONS_TABLE_SQL,
        TOTP_SUBJECT_USERNAME_SQL,
        TOTP_SUBJECT_STATE_SQL,
        TOTP_ENROLLMENT_FAILURES_SQL,
        AUDIT_ACTOR_SQL,
        AUDIT_ACTOR_ROLE_SQL,
        CHANNEL_DIGEST_HISTORY_SQL,
        AGENT_ENROLLMENT_CODES_SQL,
        USERS_SQL,
        API_KEY_REVOCATION_AUDIT_SQL,
      ]) {
        expect(sql.trim()).not.toBe('');
      }
    });

    test('schema_migrations is created idempotently', () => {
      const bare = createMemoryDatabase();
      try {
        bare.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
        expect(() => bare.exec(SCHEMA_MIGRATIONS_TABLE_SQL)).not.toThrow();
        expect(column(bare, 'schema_migrations', 'version')).toMatchObject({ pk: 1 });
        expect(column(bare, 'schema_migrations', 'applied_at')).toMatchObject({ notnull: 1 });
        expect(column(bare, 'schema_migrations', 'note')).toMatchObject({ notnull: 0 });
      } finally {
        bare.close();
      }
    });
  });

  describe('indexes', () => {
    test('the complete set of named indexes and the tables they sit on', () => {
      expect(indexRows(db).map((row) => `${row.tbl}.${row.name}`)).toEqual([
        'agent_enrollment_codes.agent_enrollment_codes_expires_at',
        'agent_keys.agent_keys_pending_rotation',
        'api_key_scope.api_key_scope_scope',
        'api_keys.api_keys_parent_key_id',
        'approvals.approvals_decision_created_at',
        'approvals.approvals_operation_id',
        'audit.audit_action_timestamp',
        'audit.audit_actor_timestamp',
        'audit.audit_timestamp',
        'backups.backups_identity_time',
        'channel_digest_history.channel_digest_history_seq',
        'channel_observers.channel_observers_last_seen',
        'container_label_overrides.container_label_overrides_watcher_agent',
        'containers.containers_identity_key',
        'containers.containers_name',
        'containers.containers_update_available',
        'containers.containers_watcher_agent',
        'containers.containers_watcher_status',
        'image_build_pushes.image_build_pushes_build',
        'image_builds.image_builds_started_at',
        'name_bindings.name_bindings_key_id',
        'notification_history.notification_history_identity_key',
        'notification_history.notification_history_trigger_id',
        'notification_outbox.notification_outbox_delivered_at',
        'notification_outbox.notification_outbox_failed_at',
        'notification_outbox.notification_outbox_status_next_attempt',
        'notification_outbox.notification_outbox_trigger_id',
        'notification_rule_trigger.notification_rule_trigger_trigger_id',
        'oidc_identities.oidc_identities_issuer_username',
        'oidc_identities.oidc_identities_username',
        'sessions.sessions_expires',
        'totp_recovery_codes.totp_recovery_codes_factor_generation_used',
        'totp_subject_versions.totp_subject_versions_username',
        'update_lifecycle_cache.update_lifecycle_cache_expires_at',
        'update_operations.update_operations_batch_id',
        'update_operations.update_operations_container_id',
        'update_operations.update_operations_identity_status',
        'update_operations.update_operations_new_container_id',
        'update_operations.update_operations_status_updated_at',
        'update_policy_retention_cache.update_policy_retention_cache_expires_at',
      ]);
    });

    test('index column order and direction match the queries they serve', () => {
      const byName = Object.fromEntries(indexRows(db).map((row) => [row.name, row.sql]));
      const squash = (sql: string) => sql.replace(/\s+/g, ' ');
      expect(squash(byName.containers_watcher_status)).toBe(
        'CREATE INDEX containers_watcher_status ON containers(watcher, status)',
      );
      expect(squash(byName.audit_timestamp)).toBe(
        'CREATE INDEX audit_timestamp ON audit(timestamp_ms DESC)',
      );
      expect(squash(byName.audit_action_timestamp)).toBe(
        'CREATE INDEX audit_action_timestamp ON audit(action, timestamp_ms DESC)',
      );
      expect(squash(byName.audit_actor_timestamp)).toBe(
        'CREATE INDEX audit_actor_timestamp ON audit(actor, timestamp_ms DESC)',
      );
      expect(squash(byName.backups_identity_time)).toBe(
        'CREATE INDEX backups_identity_time ON backups(container_identity_key, timestamp DESC)',
      );
      expect(squash(byName.update_operations_identity_status)).toBe(
        'CREATE INDEX update_operations_identity_status ON update_operations(container_identity_key, status)',
      );
      expect(squash(byName.update_operations_status_updated_at)).toBe(
        'CREATE INDEX update_operations_status_updated_at ON update_operations(status, updated_at)',
      );
      expect(squash(byName.approvals_decision_created_at)).toBe(
        'CREATE INDEX approvals_decision_created_at ON approvals(decision, created_at_ms)',
      );
      expect(squash(byName.notification_outbox_status_next_attempt)).toBe(
        'CREATE INDEX notification_outbox_status_next_attempt ON notification_outbox(status, next_attempt_at)',
      );
      expect(squash(byName.totp_recovery_codes_factor_generation_used)).toBe(
        'CREATE INDEX totp_recovery_codes_factor_generation_used ON totp_recovery_codes(factor_id, generation, used_at)',
      );
      expect(squash(byName.totp_subject_versions_username)).toBe(
        'CREATE INDEX totp_subject_versions_username ON totp_subject_versions(username, factor_version)',
      );
    });

    test('the digest history sequence index is unique, the pending rotation index is partial', () => {
      const byName = Object.fromEntries(indexRows(db).map((row) => [row.name, row.sql]));
      expect(byName.channel_digest_history_seq).toBe(
        'CREATE UNIQUE INDEX channel_digest_history_seq ON channel_digest_history(channel_key, seq)',
      );
      expect(byName.agent_keys_pending_rotation).toMatch(/^CREATE UNIQUE INDEX/);
      expect(byName.containers_update_available).toContain('WHERE update_available = 1');
    });

    test('the sequence index refuses a duplicate (channel, seq)', () => {
      const insert = db.prepare(
        `INSERT INTO channel_digest_history (channel_key, digest, seq, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, 'now', 'now')`,
      );
      insert.run('c', 'd1', 1);
      expect(() => insert.run('c', 'd2', 1)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
      insert.run('other', 'd2', 1);
    });
  });

  describe('defaults and nullability', () => {
    test.each([
      ['settings', 'internetless_mode', 1, '0'],
      ['containers', 'update_available', 1, '0'],
      ['notification_rules', 'enabled', 1, '0'],
      ['notification_rules', 'bell_enabled', 1, '0'],
      ['notification_outbox', 'attempts', 1, '0'],
      ['update_operations', 'cancel_requested', 1, '0'],
      ['channel_digest_history', 'published_at_trusted', 1, '0'],
      ['users', 'disabled', 1, '0'],
      ['totp_subject_versions', 'sessions_not_before', 1, '0'],
      ['totp_subject_versions', 'factor_failures', 1, '0'],
      ['totp_subject_versions', 'factor_locked_until', 1, '0'],
      ['totp_enrollments', 'failed_attempts', 1, '0'],
      ['ui_preferences', 'revision', 1, '1'],
    ])('%s.%s is NOT NULL=%i with default %s', (table, name, notnull, dflt) => {
      expect(column(db, table, name)).toMatchObject({ type: 'INTEGER', notnull, dflt });
    });

    test.each([
      ['settings', 'update_mode'],
      ['secrets', 'session_secret'],
      ['containers', 'agent'],
      ['containers', 'security'],
      ['containers', 'trigger_config'],
      ['update_operations', 'queue_position'],
      ['update_operations', 'old_container_was_running'],
      ['update_operations', 'old_container_stopped'],
      ['approvals', 'scan_critical'],
      ['approvals', 'decided_by'],
      ['api_keys', 'expires_at'],
      ['api_keys', 'revoked_at'],
      ['agent_keys', 'revoked_at'],
      ['audit', 'actor'],
      ['audit', 'actor_role'],
      ['totp_factors', 'last_accepted_counter'],
      ['totp_recovery_codes', 'used_at'],
      ['totp_enrollments', 'replaces_factor_id'],
      ['agent_enrollment_codes', 'consumed_at'],
      ['channel_digest_history', 'index_digest'],
      ['channel_observers', 'anchor_digest'],
    ])('%s.%s is nullable', (table, name) => {
      expect(column(db, table, name)).toMatchObject({ notnull: 0 });
    });

    test.each([
      ['containers', 'identity_key'],
      ['containers', 'name'],
      ['containers', 'status'],
      ['containers', 'watcher'],
      ['containers', 'image'],
      ['update_operations', 'status'],
      ['update_operations', 'phase'],
      ['update_operations', 'created_at'],
      ['audit', 'timestamp_ms'],
      ['audit', 'action'],
      ['approvals', 'decision'],
      ['approvals', 'candidate_ref'],
      ['api_keys', 'secret_hash'],
      ['notification_outbox', 'payload'],
      ['notification_outbox', 'next_attempt_at'],
      ['sessions', 'data'],
      ['sessions', 'expires_at'],
      ['ui_preferences', 'preferences'],
      ['totp_factors', 'secret_ciphertext'],
      ['totp_factors', 'subject_id'],
      ['totp_recovery_codes', 'code_digest'],
      ['users', 'password_hash'],
      ['users', 'username_key'],
      ['agent_enrollment_codes', 'code_hash'],
      ['channel_head', 'head_digest'],
    ])('%s.%s is NOT NULL', (table, name) => {
      expect(column(db, table, name)).toMatchObject({ notnull: 1 });
    });

    test('a bare settings row takes the documented defaults', () => {
      db.prepare('INSERT INTO settings (id) VALUES (1)').run();
      expect(db.prepare('SELECT internetless_mode, update_mode FROM settings').get()).toEqual({
        internetless_mode: 0,
        update_mode: null,
      });
    });

    test('a bare users row is enabled', () => {
      db.prepare(
        "INSERT INTO users (id, username, username_key, password_hash, role, created_at, updated_at) VALUES ('u', 'Ada', 'ada', 'h', 'viewer', 'now', 'now')",
      ).run();
      expect(db.prepare('SELECT disabled FROM users').get()).toEqual({ disabled: 0 });
    });
  });

  describe('constraints', () => {
    const SINGLETONS = ['app_info', 'settings', 'secrets'];

    test.each(SINGLETONS)('%s refuses any id but 1', (table) => {
      const columnsSql: Record<string, string> = {
        app_info: "INSERT INTO app_info (id, name, version) VALUES (?, 'n', 'v')",
        settings: 'INSERT INTO settings (id) VALUES (?)',
        secrets: 'INSERT INTO secrets (id) VALUES (?)',
      };
      const insert = db.prepare(columnsSql[table]);
      expect(() => insert.run(0)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      expect(() => insert.run(2)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      insert.run(1);
      expect(() => insert.run(1)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' }),
      );
    });

    test('users: role is one of viewer, operator, admin; disabled is 0 or 1; username_key is unique', () => {
      const insert = db.prepare(
        "INSERT INTO users (id, username, username_key, password_hash, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 'h', ?, ?, 'now', 'now')",
      );
      for (const [index, role] of ['viewer', 'operator', 'admin'].entries()) {
        insert.run(`ok${index}`, role, role, role, 0);
      }
      insert.run('flag', 'Flag', 'flag', 'viewer', 1);
      expect(() => insert.run('bad-role', 'x', 'x', 'root', 0)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      expect(() => insert.run('bad-flag', 'y', 'y', 'viewer', 2)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      expect(() => insert.run('dup', 'Admin', 'admin', 'viewer', 0)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
      // The display name is not unique, only its lowercased key.
      insert.run('same-name', 'viewer', 'viewer-2', 'viewer', 0);
    });

    test('group policies and label overrides refuse a revision below 1, and a bad scope kind', () => {
      const policy = db.prepare(
        `INSERT INTO group_policies (id, group_name, revision, update_policy, actions, created_at, created_by, updated_at, updated_by)
         VALUES (?, ?, ?, '{}', '{}', 'n', 'u', 'n', 'u')`,
      );
      expect(() => policy.run('a', 'g', 0)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      policy.run('a', 'g', 1);
      // Group names are case-sensitive.
      policy.run('b', 'G', 1);
      expect(() => policy.run('c', 'g', 1)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );

      const override = db.prepare(
        `INSERT INTO container_label_overrides (id, scope_key, watcher, scope_kind, scope_name, fields, revision, created_at, updated_at)
         VALUES (?, ?, 'local', ?, 'n', '{}', ?, 'n', 'n')`,
      );
      expect(() => override.run('a', 'k1', 'stack', 1)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      expect(() => override.run('a', 'k1', 'container', 0)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      override.run('a', 'k1', 'container', 1);
      override.run('b', 'k2', 'compose-service', 1);
      expect(
        db.prepare('SELECT agent FROM container_label_overrides WHERE id = ?').get('a'),
      ).toEqual({
        agent: '',
      });
      expect(() => override.run('c', 'k1', 'container', 1)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
    });

    test('channel tables refuse a sequence or head below 1 and negative needs', () => {
      expect(() =>
        db
          .prepare(
            "INSERT INTO channel_digest_history (channel_key, digest, seq, first_seen_at, last_seen_at) VALUES ('c', 'd', 0, 'n', 'n')",
          )
          .run(),
      ).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }));
      expect(() =>
        db
          .prepare(
            "INSERT INTO channel_head (channel_key, head_digest, head_seq, last_scan_at) VALUES ('c', 'd', 0, 'n')",
          )
          .run(),
      ).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }));
      const observer = db.prepare(
        "INSERT INTO channel_observers (channel_key, observer_key, needs_entries, needs_days, last_seen_at) VALUES ('c', ?, ?, ?, 'n')",
      );
      expect(() => observer.run('o', -1, 0)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      expect(() => observer.run('o', 0, -1)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      );
      observer.run('o', 0, 0);
    });

    test('a TOTP recovery code digest must be 64 lowercase hex characters, and goes with its factor', () => {
      db.prepare(
        `INSERT INTO totp_factors (factor_id, schema_version, subject_id, provider_id, username, factor_version,
           encryption_key_id, secret_nonce, secret_ciphertext, secret_auth_tag, algorithm, digits, period_seconds,
           allowed_skew_steps, created_at, activated_at, updated_at, recovery_generation)
         VALUES ('f1', 1, 's1', 'p', 'u', 1, 'k', 'n', 'c', 't', 'SHA1', 6, 30, 1, 'n', 'n', 'n', 1)`,
      ).run();
      const insert = db.prepare(
        "INSERT INTO totp_recovery_codes (code_id, schema_version, factor_id, subject_id, generation, code_digest, created_at) VALUES (?, 1, ?, 's1', 1, ?, 'n')",
      );
      const valid = 'a'.repeat(64);
      insert.run('c1', 'f1', valid);
      for (const bad of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), `${'a'.repeat(63)}g`]) {
        expect(() => insert.run('bad', 'f1', bad)).toThrow(
          expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
        );
      }
      // The same digest in the same factor generation is a duplicate.
      expect(() => insert.run('c2', 'f1', valid)).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
      expect(() => insert.run('c3', 'ghost', '1'.repeat(64))).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
      );
      db.prepare("DELETE FROM totp_factors WHERE factor_id = 'f1'").run();
      expect(db.prepare('SELECT COUNT(*) AS n FROM totp_recovery_codes').get()).toEqual({ n: 0 });
    });

    test('TOTP factors and enrollments hold one row per subject', () => {
      const enroll = db.prepare(
        `INSERT INTO totp_enrollments (enrollment_id, schema_version, subject_id, provider_id, username,
           expected_factor_version, encryption_key_id, secret_nonce, secret_ciphertext, secret_auth_tag, created_at, expires_at)
         VALUES (?, 1, ?, 'p', 'u', 1, 'k', 'n', 'c', 't', 'n', 'n')`,
      );
      enroll.run('e1', 's1');
      expect(() => enroll.run('e2', 's1')).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
    });

    test('notification rule children cascade with their rule and refuse an orphan', () => {
      db.prepare(
        "INSERT INTO notification_rules (id, name, description, bell_threshold) VALUES ('r', 'n', 'd', 'all')",
      ).run();
      db.prepare(
        "INSERT INTO notification_rule_trigger (rule_id, trigger_id, ordinal) VALUES ('r', 't', 0)",
      ).run();
      db.prepare(
        "INSERT INTO notification_rule_template (rule_id, trigger_id, field, value) VALUES ('r', 't', 'f', 'v')",
      ).run();
      expect(() =>
        db
          .prepare(
            "INSERT INTO notification_rule_trigger (rule_id, trigger_id, ordinal) VALUES ('ghost', 't', 0)",
          )
          .run(),
      ).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }));
      db.prepare("DELETE FROM notification_rules WHERE id = 'r'").run();
      expect(db.prepare('SELECT COUNT(*) AS n FROM notification_rule_trigger').get()).toEqual({
        n: 0,
      });
      expect(db.prepare('SELECT COUNT(*) AS n FROM notification_rule_template').get()).toEqual({
        n: 0,
      });
    });

    test('composite primary keys hold one row per pair', () => {
      db.prepare(
        "INSERT INTO api_keys (key_id, schema_version, name, secret_hash, created_at, created_by) VALUES ('k', 1, 'n', 'h', 'n', 'u')",
      ).run();
      const scope = db.prepare("INSERT INTO api_key_scope (key_id, scope) VALUES ('k', ?)");
      scope.run('read');
      scope.run('write');
      expect(() => scope.run('read')).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' }),
      );
    });
  });
});
