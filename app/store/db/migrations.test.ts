import { createMemoryDatabase } from '../../test/sqlite-db.js';
import type { Database } from './driver.js';
import { StoreConstraintError } from './driver.js';
import {
  AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
  AGENT_KEY_ROTATION_MIGRATION_VERSION,
  AGENT_OPERATION_ID_MIGRATION_VERSION,
  API_KEY_RESTRICTIONS_MIGRATION_VERSION,
  API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
  AUDIT_ACTOR_MIGRATION_VERSION,
  AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
  assertSchemaSupported,
  CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
  GPU_MONITORING_MIGRATION_VERSION,
  GROUP_POLICIES_MIGRATION_VERSION,
  getAppliedSchemaVersions,
  IMAGE_BUILDS_MIGRATION_VERSION,
  LABEL_OVERRIDES_MIGRATION_VERSION,
  MIGRATIONS,
  migrate,
  OIDC_IDENTITIES_MIGRATION_VERSION,
  OIDC_KEY_OWNERS_MIGRATION_VERSION,
  REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
  ROLLBACK_RECOVERY_MIGRATION_VERSION,
  StoreSchemaTooNewError,
  TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
  TOTP_MIGRATION_VERSION,
  TOTP_SUBJECT_STATE_MIGRATION_VERSION,
  TOTP_SUBJECT_USERNAME_MIGRATION_VERSION,
  UI_PREFERENCES_REVISION_MIGRATION_VERSION,
  UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
  USERS_MIGRATION_VERSION,
} from './migrations.js';

const { logMock } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('../../log/index.js', () => ({
  default: { child: () => logMock },
}));

describe('store/db/migrations', () => {
  let db: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMemoryDatabase();
  });

  afterEach(() => {
    db.close();
  });

  test('applies every shipped migration on a fresh database', () => {
    expect(migrate(db)).toEqual(MIGRATIONS.map((migration) => migration.version));
    expect(getAppliedSchemaVersions(db)).toEqual(MIGRATIONS.map((migration) => migration.version));
    expect(logMock.info).toHaveBeenCalledWith(expect.stringContaining('initial schema'));
  });

  test('rotation migration preserves existing keys, revocations and name bindings', () => {
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < AGENT_KEY_ROTATION_MIGRATION_VERSION),
    );
    db.prepare(
      'INSERT INTO agent_keys (key_id, pubkey, label, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)',
    ).run('active', 'public-a', 'agent', 'created', null);
    db.prepare(
      'INSERT INTO agent_keys (key_id, pubkey, label, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)',
    ).run('revoked', 'public-b', 'old', 'created', 'revoked-at');
    db.prepare('INSERT INTO name_bindings (agent_name, key_id, last_seen_at) VALUES (?, ?, ?)').run(
      'production',
      'active',
      42,
    );
    expect(migrate(db)).toEqual([
      AGENT_KEY_ROTATION_MIGRATION_VERSION,
      AUDIT_ACTOR_MIGRATION_VERSION,
      UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);
    expect(db.prepare('SELECT * FROM agent_keys ORDER BY key_id').all()).toEqual([
      {
        key_id: 'active',
        pubkey: 'public-a',
        label: 'agent',
        created_at: 'created',
        revoked_at: null,
        rotation_parent_id: null,
        rotation_agent_name: null,
      },
      {
        key_id: 'revoked',
        pubkey: 'public-b',
        label: 'old',
        created_at: 'created',
        revoked_at: 'revoked-at',
        rotation_parent_id: null,
        rotation_agent_name: null,
      },
    ]);
    expect(db.prepare('SELECT * FROM name_bindings').all()).toEqual([
      { agent_name: 'production', key_id: 'active', last_seen_at: 42 },
    ]);
  });

  test('is idempotent: a second run applies nothing', () => {
    migrate(db);
    expect(migrate(db)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({
      n: MIGRATIONS.length,
    });
  });

  test('applies the TOTP tables as version 10 even when 7 to 9 are not present yet', () => {
    expect(TOTP_MIGRATION_VERSION).toBe(10);
    const withGap = MIGRATIONS.filter(
      (migration) => migration.version < 7 || migration.version === TOTP_MIGRATION_VERSION,
    );
    expect(migrate(db, withGap)).toEqual([1, 2, 3, 4, 5, 6, TOTP_MIGRATION_VERSION]);
    expect(
      db.prepare("SELECT name FROM sqlite_schema WHERE name = 'totp_factors'").all(),
    ).toHaveLength(1);
  });

  test('a database migrated before TOTP existed picks the tables up later', () => {
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < TOTP_MIGRATION_VERSION),
    );
    expect(migrate(db)).toEqual([
      TOTP_MIGRATION_VERSION,
      TOTP_SUBJECT_USERNAME_MIGRATION_VERSION,
      TOTP_SUBJECT_STATE_MIGRATION_VERSION,
      TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
      AGENT_KEY_ROTATION_MIGRATION_VERSION,
      AUDIT_ACTOR_MIGRATION_VERSION,
      UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);
  });

  test('migration 11 adds the username column and backfills it from existing factors', () => {
    expect(TOTP_SUBJECT_USERNAME_MIGRATION_VERSION).toBe(11);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < TOTP_SUBJECT_USERNAME_MIGRATION_VERSION),
    );
    db.prepare(
      `INSERT INTO totp_factors (factor_id, schema_version, subject_id, provider_id, username,
         factor_version, encryption_key_id, secret_nonce, secret_ciphertext, secret_auth_tag,
         algorithm, digits, period_seconds, allowed_skew_steps, created_at, activated_at,
         updated_at, last_accepted_counter, recovery_generation)
       VALUES ('f', 1, 'with-factor', 'basic.one', 'scott', 1, 'k1', 'n', 'c', 'a',
         'SHA1', 6, 30, 1, 't', 't', 't', 1, 1)`,
    ).run();
    db.prepare('INSERT INTO totp_subject_versions (subject_id, factor_version) VALUES (?, ?)').run(
      'with-factor',
      1,
    );
    db.prepare('INSERT INTO totp_subject_versions (subject_id, factor_version) VALUES (?, ?)').run(
      'removed',
      2,
    );

    expect(migrate(db)).toEqual([
      TOTP_SUBJECT_USERNAME_MIGRATION_VERSION,
      TOTP_SUBJECT_STATE_MIGRATION_VERSION,
      TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
      AGENT_KEY_ROTATION_MIGRATION_VERSION,
      AUDIT_ACTOR_MIGRATION_VERSION,
      UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    const rows = db
      .prepare('SELECT subject_id, username FROM totp_subject_versions ORDER BY subject_id')
      .all();
    expect(rows).toEqual([
      { subject_id: 'removed', username: null },
      { subject_id: 'with-factor', username: 'scott' },
    ]);
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'totp_subject_versions_username'")
        .all(),
    ).toHaveLength(1);
  });

  test('migration 12 adds the revocation marker and factor failure state, defaulting existing rows to none', () => {
    expect(TOTP_SUBJECT_STATE_MIGRATION_VERSION).toBe(12);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < TOTP_SUBJECT_STATE_MIGRATION_VERSION),
    );
    db.prepare(
      'INSERT INTO totp_subject_versions (subject_id, factor_version, username) VALUES (?, ?, ?)',
    ).run('existing', 3, 'scott');

    expect(migrate(db)).toEqual([
      TOTP_SUBJECT_STATE_MIGRATION_VERSION,
      TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
      AGENT_KEY_ROTATION_MIGRATION_VERSION,
      AUDIT_ACTOR_MIGRATION_VERSION,
      UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(
      db
        .prepare(
          `SELECT subject_id, factor_version, sessions_not_before, factor_failures,
                  factor_locked_until FROM totp_subject_versions`,
        )
        .all(),
    ).toEqual([
      {
        subject_id: 'existing',
        factor_version: 3,
        sessions_not_before: 0,
        factor_failures: 0,
        factor_locked_until: 0,
      },
    ]);
  });

  test('migration 13 adds the failed-confirmation count to pending enrollments, starting existing rows at zero', () => {
    expect(TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION).toBe(13);
    migrate(
      db,
      MIGRATIONS.filter(
        (migration) => migration.version < TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
      ),
    );
    db.prepare(
      `INSERT INTO totp_enrollments (enrollment_id, schema_version, subject_id, provider_id,
         username, expected_factor_version, replaces_factor_id, encryption_key_id, secret_nonce,
         secret_ciphertext, secret_auth_tag, created_at, expires_at)
       VALUES ('pending', 1, 'subject', 'basic.one', 'scott', 0, NULL, 'k1', 'n', 'c', 'a', 't', 't')`,
    ).run();

    expect(migrate(db)).toEqual([
      TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
      AGENT_KEY_ROTATION_MIGRATION_VERSION,
      AUDIT_ACTOR_MIGRATION_VERSION,
      UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT enrollment_id, failed_attempts FROM totp_enrollments').all()).toEqual(
      [{ enrollment_id: 'pending', failed_attempts: 0 }],
    );
    expect(MIGRATIONS.at(-1)?.version).toBe(ROLLBACK_RECOVERY_MIGRATION_VERSION);
  });

  test('migration 20 adds the enrollment code table without touching existing agent keys', () => {
    expect(AGENT_ENROLLMENT_CODES_MIGRATION_VERSION).toBe(20);
    migrate(
      db,
      MIGRATIONS.filter(
        (migration) => migration.version < AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      ),
    );
    db.prepare(
      'INSERT INTO agent_keys (key_id, pubkey, label, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)',
    ).run('active', 'public-a', 'agent', 'created', null);

    expect(migrate(db)).toEqual([
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT key_id FROM agent_keys').all()).toEqual([{ key_id: 'active' }]);
    expect(db.prepare('SELECT * FROM agent_enrollment_codes').all()).toEqual([]);
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'agent_enrollment_codes_expires_at'")
        .all(),
    ).toHaveLength(1);
  });

  test('migration 21 adds the users table without touching existing rows', () => {
    expect(USERS_MIGRATION_VERSION).toBe(21);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < USERS_MIGRATION_VERSION),
    );
    db.prepare(
      'INSERT INTO agent_keys (key_id, pubkey, label, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)',
    ).run('active', 'public-a', 'agent', 'created', null);

    expect(migrate(db)).toEqual([
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT key_id FROM agent_keys').all()).toEqual([{ key_id: 'active' }]);
    expect(db.prepare('SELECT * FROM users').all()).toEqual([]);
    const insert = db.prepare(
      'INSERT INTO users (id, username, username_key, password_hash, role, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
    );
    insert.run('1', 'Alice', 'alice', 'h', 'viewer', 't', 't');
    expect(() => insert.run('2', 'ALICE', 'alice', 'h', 'viewer', 't', 't')).toThrow();
    expect(() => insert.run('3', 'bob', 'bob', 'h', 'root', 't', 't')).toThrow();
  });

  test('migration 22 adds the revocation audit table without touching existing api keys', () => {
    expect(API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION).toBe(22);
    migrate(
      db,
      MIGRATIONS.filter(
        (migration) => migration.version < API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      ),
    );
    db.prepare(
      'INSERT INTO api_keys (key_id, schema_version, name, secret_hash, created_at, created_by, revoked_at, revoked_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
    ).run('abcdef012345', 'ci', 'hash', 't', 'user:scott', 't', 'user:scott');

    expect(migrate(db)).toEqual([
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT key_id FROM api_keys').all()).toEqual([{ key_id: 'abcdef012345' }]);
    expect(db.prepare('SELECT * FROM api_key_revocation_audit').all()).toEqual([]);
    const insert = db.prepare(
      'INSERT INTO api_key_revocation_audit (key_id, revoked_by, revoked_key_ids, revoked_at) VALUES (?, ?, ?, ?)',
    );
    expect(insert.run('abcdef012345', 'user:scott', '["abcdef012345"]', 't').lastInsertRowid).toBe(
      1,
    );
    expect(() => insert.run(null as never, 'user:scott', '[]', 't')).toThrow();
  });

  test('migration 23 adds api_key_restriction and leaves existing keys unrestricted', () => {
    expect(API_KEY_RESTRICTIONS_MIGRATION_VERSION).toBe(23);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < API_KEY_RESTRICTIONS_MIGRATION_VERSION),
    );
    db.prepare(
      `INSERT INTO api_keys (key_id, schema_version, name, secret_hash, created_at, created_by)
       VALUES ('legacy', 1, 'old', 'hash', 't', 'user:scott')`,
    ).run();
    db.prepare("INSERT INTO api_key_scope (key_id, scope) VALUES ('legacy', 'read')").run();

    expect(migrate(db)).toEqual([
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT scope FROM api_key_scope WHERE key_id = ?').all('legacy')).toEqual([
      { scope: 'read' },
    ]);
    expect(db.prepare('SELECT * FROM api_key_restriction').all()).toEqual([]);

    const insert = db.prepare(
      'INSERT INTO api_key_restriction (key_id, kind, value) VALUES (?, ?, ?)',
    );
    insert.run('legacy', 'agent', 'edge-a');
    expect(() => insert.run('legacy', 'agent', 'edge-a')).toThrow();
    expect(() => insert.run('legacy', 'container', 'x')).toThrow();
    db.prepare("DELETE FROM api_keys WHERE key_id = 'legacy'").run();
    expect(db.prepare('SELECT * FROM api_key_restriction').all()).toEqual([]);
  });

  test('migration 24 adds oidc_identities and keeps legacy preference rows keyed by username', () => {
    expect(OIDC_IDENTITIES_MIGRATION_VERSION).toBe(24);
    expect(OIDC_IDENTITIES_MIGRATION_VERSION).toBe(API_KEY_RESTRICTIONS_MIGRATION_VERSION + 1);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < OIDC_IDENTITIES_MIGRATION_VERSION),
    );
    db.prepare(
      `INSERT INTO ui_preferences (username, schema_version, preferences, updated_at, revision)
       VALUES ('alice@example.com', 11, '{"theme":"dark"}', '2026-07-11T12:00:00.000Z', 3)`,
    ).run();

    expect(migrate(db)).toEqual([
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT * FROM ui_preferences').all()).toEqual([
      {
        username: 'alice@example.com',
        schema_version: 11,
        preferences: '{"theme":"dark"}',
        updated_at: '2026-07-11T12:00:00.000Z',
        revision: 3,
      },
    ]);
    expect(db.prepare('SELECT * FROM oidc_identities').all()).toEqual([]);

    const insert = db.prepare(
      `INSERT INTO oidc_identities (id, issuer, subject, username, created_at, updated_at)
       VALUES (?, ?, ?, ?, 't', 't')`,
    );
    insert.run('1', 'https://idp', 'sub-a', 'alice@example.com');
    // One identity per (issuer, subject).
    expect(() => insert.run('2', 'https://idp', 'sub-a', 'other@example.com')).toThrow(
      StoreConstraintError,
    );
    // The same subject at another issuer is a different identity.
    insert.run('3', 'https://other-idp', 'sub-a', 'alice@example.com');
    // A username is held by one identity per issuer, but a released (NULL) name is not held.
    expect(() => insert.run('4', 'https://idp', 'sub-b', 'alice@example.com')).toThrow(
      StoreConstraintError,
    );
    insert.run('5', 'https://idp', 'sub-c', null);
    insert.run('6', 'https://idp', 'sub-d', null);
    // Empty issuer and subject are not identities.
    expect(() => insert.run('7', '', 'sub-e', 'x')).toThrow();
    expect(() => insert.run('8', 'https://idp', '', 'x')).toThrow();
  });

  test('migration 25 moves root keys of a uniquely linked name to the identity and leaves the rest', () => {
    expect(OIDC_KEY_OWNERS_MIGRATION_VERSION).toBe(25);
    expect(OIDC_KEY_OWNERS_MIGRATION_VERSION).toBe(OIDC_IDENTITIES_MIGRATION_VERSION + 1);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < OIDC_KEY_OWNERS_MIGRATION_VERSION),
    );
    const insertIdentity = db.prepare(
      `INSERT INTO oidc_identities (id, issuer, subject, username, created_at, updated_at)
       VALUES (?, ?, ?, ?, 't', 't')`,
    );
    insertIdentity.run('id-alice', 'https://idp', 'sub-alice', 'alice');
    insertIdentity.run('id-bob-a', 'https://idp-a', 'sub-bob-a', 'bob');
    insertIdentity.run('id-bob-b', 'https://idp-b', 'sub-bob-b', 'bob');
    insertIdentity.run('id-lara', 'https://idp', 'sub-lara', 'Lara');
    insertIdentity.run('id-released', 'https://idp', 'sub-released', null);
    db.prepare(
      `INSERT INTO users (id, username, username_key, password_hash, role, disabled, created_at, updated_at)
       VALUES ('u1', 'Lara', 'lara', 'hash', 'viewer', 0, 't', 't')`,
    ).run();
    const insertKey = db.prepare(
      `INSERT INTO api_keys (key_id, schema_version, name, secret_hash, created_at, created_by, parent_key_id)
       VALUES (?, 1, 'k', 'h', 't', ?, ?)`,
    );
    insertKey.run('aaaaaaaaaaaa', 'user:alice', null);
    insertKey.run('bbbbbbbbbbbb', 'user:bob', null);
    insertKey.run('cccccccccccc', 'user:carol', null);
    insertKey.run('dddddddddddd', 'user:Lara', null);
    insertKey.run('eeeeeeeeeeee', 'api-key:aaaaaaaaaaaa', 'aaaaaaaaaaaa');
    insertKey.run('ffffffffffff', 'user:oidc:id-alice', null);
    insertKey.run('111111111111', 'user:alice2', null);

    expect(migrate(db)).toEqual([
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(
      db.prepare('SELECT key_id, created_by, created_by_name FROM api_keys ORDER BY key_id').all(),
    ).toEqual([
      { key_id: '111111111111', created_by: 'user:alice2', created_by_name: null },
      // Linked to exactly one identity: owned by it, the name kept for display.
      { key_id: 'aaaaaaaaaaaa', created_by: 'user:oidc:id-alice', created_by_name: 'alice' },
      // Two issuers hold the name, so it is not provably one subject: unchanged.
      { key_id: 'bbbbbbbbbbbb', created_by: 'user:bob', created_by_name: null },
      // No identity holds it yet: it moves on that user's first login.
      { key_id: 'cccccccccccc', created_by: 'user:carol', created_by_name: null },
      // A local user holds the name: a local user's keys are never touched.
      { key_id: 'dddddddddddd', created_by: 'user:Lara', created_by_name: null },
      // Child keys name their parent, not a person.
      { key_id: 'eeeeeeeeeeee', created_by: 'api-key:aaaaaaaaaaaa', created_by_name: null },
      // Already an identity owner: left as it is.
      { key_id: 'ffffffffffff', created_by: 'user:oidc:id-alice', created_by_name: null },
    ]);
    expect(
      db
        .prepare("SELECT name FROM pragma_table_info('audit') WHERE name = 'actor_identity_id'")
        .all(),
    ).toHaveLength(1);
  });

  test('migration 16 indexes update_operations.new_container_id', () => {
    expect(UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION).toBe(16);
    migrate(
      db,
      MIGRATIONS.filter(
        (migration) =>
          migration.version < UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      ),
    );

    expect(migrate(db)).toEqual([
      UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'update_operations_new_container_id'")
        .all(),
    ).toHaveLength(1);
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM update_operations WHERE new_container_id = ?')
      .all('x');
    expect(JSON.stringify(plan)).toContain('update_operations_new_container_id');
  });

  test('migration 15 adds a nullable audit.actor, leaves existing rows null and indexes it', () => {
    expect(AUDIT_ACTOR_MIGRATION_VERSION).toBe(15);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < AUDIT_ACTOR_MIGRATION_VERSION),
    );
    db.prepare(
      `INSERT INTO audit (id, timestamp, timestamp_ms, action, container_name, status)
       VALUES ('old', '2026-01-01T00:00:00.000Z', 1, 'update-applied', 'web', 'success')`,
    ).run();

    expect(migrate(db)).toEqual([
      AUDIT_ACTOR_MIGRATION_VERSION,
      UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT id, actor FROM audit').all()).toEqual([{ id: 'old', actor: null }]);
    expect(
      db.prepare("SELECT name FROM sqlite_schema WHERE name = 'audit_actor_timestamp'").all(),
    ).toHaveLength(1);
  });

  test('migration 17 adds ui_preferences.revision and starts existing rows at 1', () => {
    expect(UI_PREFERENCES_REVISION_MIGRATION_VERSION).toBe(17);
    migrate(
      db,
      MIGRATIONS.filter(
        (migration) => migration.version < UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      ),
    );
    db.prepare(
      `INSERT INTO ui_preferences (username, schema_version, preferences, updated_at)
       VALUES ('alice', 11, '{}', '2026-07-11T12:00:00.000Z')`,
    ).run();

    expect(migrate(db)).toEqual([
      UI_PREFERENCES_REVISION_MIGRATION_VERSION,
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT username, revision FROM ui_preferences').all()).toEqual([
      { username: 'alice', revision: 1 },
    ]);
  });

  test('migration 18 adds a nullable audit.actor_role and leaves existing rows null', () => {
    expect(AUDIT_ACTOR_ROLE_MIGRATION_VERSION).toBe(18);
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version < AUDIT_ACTOR_ROLE_MIGRATION_VERSION),
    );
    db.prepare(
      `INSERT INTO audit (id, timestamp, timestamp_ms, action, container_name, status, actor)
       VALUES ('old', '2026-01-01T00:00:00.000Z', 1, 'update-applied', 'web', 'success', 'alice')`,
    ).run();

    expect(migrate(db)).toEqual([
      AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    expect(db.prepare('SELECT id, actor, actor_role FROM audit').all()).toEqual([
      { id: 'old', actor: 'alice', actor_role: null },
    ]);
  });

  test('migration 19 adds the channel digest history tables and nothing else', () => {
    expect(CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION).toBe(19);
    migrate(
      db,
      MIGRATIONS.filter(
        (migration) => migration.version < CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      ),
    );

    expect(migrate(db)).toEqual([
      CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
      AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
      USERS_MIGRATION_VERSION,
      API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
      API_KEY_RESTRICTIONS_MIGRATION_VERSION,
      OIDC_IDENTITIES_MIGRATION_VERSION,
      OIDC_KEY_OWNERS_MIGRATION_VERSION,
      IMAGE_BUILDS_MIGRATION_VERSION,
      GPU_MONITORING_MIGRATION_VERSION,
      REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
      AGENT_OPERATION_ID_MIGRATION_VERSION,
      ROLLBACK_RECOVERY_MIGRATION_VERSION,
    ]);

    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'channel_%'")
      .all()
      .map((row) => String(row.name))
      .sort();
    expect(tables).toEqual(['channel_digest_history', 'channel_head', 'channel_observers']);
  });

  test('records the version, the note and when it was applied', () => {
    migrate(db);
    const row = db.prepare('SELECT version, note, applied_at FROM schema_migrations').get();
    expect(row).toMatchObject({ version: 1, note: 'initial schema' });
    expect(String(row?.applied_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test('reads an empty applied set before anything has run', () => {
    expect(getAppliedSchemaVersions(db)).toEqual([]);
  });

  test('applies pending migrations in version order regardless of list order', () => {
    migrate(db, [
      { version: 20, note: 'second', sql: 'CREATE TABLE later (id INTEGER PRIMARY KEY) STRICT;' },
      { version: 10, note: 'first', sql: 'CREATE TABLE earlier (id INTEGER PRIMARY KEY) STRICT;' },
    ]);
    expect(getAppliedSchemaVersions(db)).toEqual([10, 20]);
  });

  test('applies only the versions that are missing', () => {
    migrate(db, [
      { version: 1, note: 'one', sql: 'CREATE TABLE one (id INTEGER PRIMARY KEY) STRICT;' },
    ]);
    expect(
      migrate(db, [
        { version: 1, note: 'one', sql: 'CREATE TABLE one (id INTEGER PRIMARY KEY) STRICT;' },
        { version: 2, note: 'two', sql: 'CREATE TABLE two (id INTEGER PRIMARY KEY) STRICT;' },
      ]),
    ).toEqual([2]);
  });

  test('leaves the schema and the bookkeeping consistent when a migration throws', () => {
    expect(() =>
      migrate(db, [
        { version: 1, note: 'ok', sql: 'CREATE TABLE ok (id INTEGER PRIMARY KEY) STRICT;' },
        { version: 2, note: 'broken', sql: 'CREATE TABLE ; ;' },
      ]),
    ).toThrow();
    expect(getAppliedSchemaVersions(db)).toEqual([]);
    expect(
      db
        .prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type = 'table' AND name = 'ok'")
        .get(),
    ).toEqual({ n: 0 });
  });

  describe('group policies migration', () => {
    const insertPolicy = (database: Database, id: string, group: string, revision = 1) =>
      database
        .prepare(
          `INSERT INTO group_policies
             (id, group_name, revision, update_policy, actions, created_at, created_by, updated_at, updated_by)
           VALUES (?, ?, ?, '{}', '{}', 'now', 'user:admin', 'now', 'user:admin')`,
        )
        .run(id, group, revision);

    test('is appended after every earlier version and applies exactly once', () => {
      const versions = MIGRATIONS.map((migration) => migration.version);
      expect(versions.filter((version) => version > GROUP_POLICIES_MIGRATION_VERSION)).toEqual([
        LABEL_OVERRIDES_MIGRATION_VERSION,
        TOTP_MIGRATION_VERSION,
        TOTP_SUBJECT_USERNAME_MIGRATION_VERSION,
        TOTP_SUBJECT_STATE_MIGRATION_VERSION,
        TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
        AGENT_KEY_ROTATION_MIGRATION_VERSION,
        AUDIT_ACTOR_MIGRATION_VERSION,
        UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
        UI_PREFERENCES_REVISION_MIGRATION_VERSION,
        AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
        CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
        AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
        USERS_MIGRATION_VERSION,
        API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
        API_KEY_RESTRICTIONS_MIGRATION_VERSION,
        OIDC_IDENTITIES_MIGRATION_VERSION,
        OIDC_KEY_OWNERS_MIGRATION_VERSION,
        IMAGE_BUILDS_MIGRATION_VERSION,
        GPU_MONITORING_MIGRATION_VERSION,
        REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
        AGENT_OPERATION_ID_MIGRATION_VERSION,
        ROLLBACK_RECOVERY_MIGRATION_VERSION,
      ]);
      expect(migrate(db)).toContain(GROUP_POLICIES_MIGRATION_VERSION);
      expect(migrate(db)).toEqual([]);
      expect(
        db
          .prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = ?')
          .get(GROUP_POLICIES_MIGRATION_VERSION),
      ).toEqual({ n: 1 });
    });

    test('creates a STRICT group_policies table keyed by an exact-case unique group name', () => {
      migrate(db);
      const tableSql = String(
        db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'group_policies'").get()?.sql,
      );
      expect(tableSql).toContain('STRICT');

      insertPolicy(db, 'policy-lower', 'payments');
      insertPolicy(db, 'policy-upper', 'Payments');
      insertPolicy(db, 'policy-padded', ' payments ');
      expect(() => insertPolicy(db, 'policy-duplicate', 'payments')).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
      expect(
        db
          .prepare('SELECT group_name FROM group_policies ORDER BY id')
          .all()
          .map((row) => row.group_name),
      ).toEqual(['payments', ' payments ', 'Payments']);
    });

    test('rejects a revision below 1 and a body of the wrong type', () => {
      migrate(db);
      expect(() => insertPolicy(db, 'policy-zero', 'payments', 0)).toThrow(StoreConstraintError);
      expect(() =>
        db
          .prepare(
            `INSERT INTO group_policies
               (id, group_name, revision, update_policy, actions, created_at, created_by, updated_at, updated_by)
             VALUES ('policy-typed', 'payments', 'one', '{}', '{}', 'now', 'u', 'now', 'u')`,
          )
          .run(),
      ).toThrow(StoreConstraintError);
    });

    test('adds a nullable containers.group_policy column to an existing database in place', () => {
      migrate(
        db,
        MIGRATIONS.filter((migration) => migration.version < GROUP_POLICIES_MIGRATION_VERSION),
      );
      db.prepare(
        `INSERT INTO containers (id, identity_key, name, display_name, status, watcher, image_name, image_tag_value, image)
         VALUES ('existing', '::local::existing', 'existing', 'existing', 'running', 'local', 'library/web', '1', '{}')`,
      ).run();

      expect(migrate(db)).toEqual([
        GROUP_POLICIES_MIGRATION_VERSION,
        LABEL_OVERRIDES_MIGRATION_VERSION,
        TOTP_MIGRATION_VERSION,
        TOTP_SUBJECT_USERNAME_MIGRATION_VERSION,
        TOTP_SUBJECT_STATE_MIGRATION_VERSION,
        TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
        AGENT_KEY_ROTATION_MIGRATION_VERSION,
        AUDIT_ACTOR_MIGRATION_VERSION,
        UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
        UI_PREFERENCES_REVISION_MIGRATION_VERSION,
        AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
        CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
        AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
        USERS_MIGRATION_VERSION,
        API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
        API_KEY_RESTRICTIONS_MIGRATION_VERSION,
        OIDC_IDENTITIES_MIGRATION_VERSION,
        OIDC_KEY_OWNERS_MIGRATION_VERSION,
        IMAGE_BUILDS_MIGRATION_VERSION,
        GPU_MONITORING_MIGRATION_VERSION,
        REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
        AGENT_OPERATION_ID_MIGRATION_VERSION,
        ROLLBACK_RECOVERY_MIGRATION_VERSION,
      ]);
      expect(db.prepare("SELECT group_policy FROM containers WHERE id = 'existing'").get()).toEqual(
        { group_policy: null },
      );
    });
  });
  describe('label overrides migration', () => {
    const insertOverride = (
      database: Database,
      id: string,
      scopeKey: string,
      overrides: { kind?: string; revision?: number } = {},
    ) =>
      database
        .prepare(
          `INSERT INTO container_label_overrides
             (id, scope_key, agent, watcher, scope_kind, scope_name, fields, revision, created_at, updated_at)
           VALUES (?, ?, '', 'local', ?, 'web', '{}', ?, 'now', 'now')`,
        )
        .run(id, scopeKey, overrides.kind ?? 'container', overrides.revision ?? 1);

    test('is appended after the group policies migration and applies exactly once', () => {
      expect(
        MIGRATIONS.find((migration) => migration.version > GROUP_POLICIES_MIGRATION_VERSION)
          ?.version,
      ).toBe(LABEL_OVERRIDES_MIGRATION_VERSION);
      expect(LABEL_OVERRIDES_MIGRATION_VERSION).toBe(GROUP_POLICIES_MIGRATION_VERSION + 1);
      expect(migrate(db)).toContain(LABEL_OVERRIDES_MIGRATION_VERSION);
      expect(migrate(db)).toEqual([]);
    });

    test('creates a STRICT table with a unique scope key, a scope kind and a revision floor', () => {
      migrate(db);
      expect(
        String(
          db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'container_label_overrides'").get()
            ?.sql,
        ),
      ).toContain('STRICT');
      insertOverride(db, 'one', '::local::web');
      expect(() => insertOverride(db, 'two', '::local::web')).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
      );
      expect(() => insertOverride(db, 'three', '::local::api', { kind: 'pod' })).toThrow(
        StoreConstraintError,
      );
      expect(() => insertOverride(db, 'four', '::local::api', { revision: 0 })).toThrow(
        StoreConstraintError,
      );
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name = 'container_label_overrides_watcher_agent'",
          )
          .get(),
      ).toEqual({ name: 'container_label_overrides_watcher_agent' });
    });

    test('adds a nullable containers.label_owned column to an existing database in place', () => {
      migrate(
        db,
        MIGRATIONS.filter((migration) => migration.version < LABEL_OVERRIDES_MIGRATION_VERSION),
      );
      db.prepare(
        `INSERT INTO containers (id, identity_key, name, display_name, status, watcher, image_name, image_tag_value, image)
         VALUES ('existing', '::local::existing', 'existing', 'existing', 'running', 'local', 'library/web', '1', '{}')`,
      ).run();

      expect(migrate(db)).toEqual([
        LABEL_OVERRIDES_MIGRATION_VERSION,
        TOTP_MIGRATION_VERSION,
        TOTP_SUBJECT_USERNAME_MIGRATION_VERSION,
        TOTP_SUBJECT_STATE_MIGRATION_VERSION,
        TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
        AGENT_KEY_ROTATION_MIGRATION_VERSION,
        AUDIT_ACTOR_MIGRATION_VERSION,
        UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
        UI_PREFERENCES_REVISION_MIGRATION_VERSION,
        AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
        CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
        AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
        USERS_MIGRATION_VERSION,
        API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
        API_KEY_RESTRICTIONS_MIGRATION_VERSION,
        OIDC_IDENTITIES_MIGRATION_VERSION,
        OIDC_KEY_OWNERS_MIGRATION_VERSION,
        IMAGE_BUILDS_MIGRATION_VERSION,
        GPU_MONITORING_MIGRATION_VERSION,
        REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
        AGENT_OPERATION_ID_MIGRATION_VERSION,
        ROLLBACK_RECOVERY_MIGRATION_VERSION,
      ]);
      expect(db.prepare("SELECT label_owned FROM containers WHERE id = 'existing'").get()).toEqual({
        label_owned: null,
      });
    });
  });

  describe('schema version guard', () => {
    const highest = Math.max(...MIGRATIONS.map((migration) => migration.version));

    test('migrate refuses a database recorded at a newer schema version and changes nothing', () => {
      migrate(db);
      db.prepare(
        "INSERT INTO schema_migrations (version, applied_at, note) VALUES (?, 'now', 'future')",
      ).run(highest + 3);

      expect(() => migrate(db)).toThrow(StoreSchemaTooNewError);
      expect(getAppliedSchemaVersions(db)).toEqual([
        ...MIGRATIONS.map((m) => m.version),
        highest + 3,
      ]);
    });

    test('the error names both versions and both restore paths', () => {
      migrate(db);
      db.prepare(
        "INSERT INTO schema_migrations (version, applied_at, note) VALUES (?, 'now', 'future')",
      ).run(highest + 1);

      let thrown: unknown;
      try {
        assertSchemaSupported(db, MIGRATIONS, '/store/dd.sqlite');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(StoreSchemaTooNewError);
      const error = thrown as StoreSchemaTooNewError;
      expect(error.databaseVersion).toBe(highest + 1);
      expect(error.supportedVersion).toBe(highest);
      expect(error.message).toContain(`version ${highest + 1}`);
      expect(error.message).toContain(`version ${highest}`);
      expect(error.message).toContain('at /store/dd.sqlite');
      expect(error.message).toContain('newer Drydock build');
      expect(error.message).toContain('pre-migration');
    });

    test('an empty or current database is supported and returns its applied versions', () => {
      expect(assertSchemaSupported(db)).toEqual([]);
      migrate(db);
      expect(assertSchemaSupported(db)).toEqual(MIGRATIONS.map((m) => m.version));
    });

    test('an empty migration list supports only an empty database', () => {
      expect(assertSchemaSupported(db, [])).toEqual([]);
      migrate(db);
      expect(() => assertSchemaSupported(db, [])).toThrow(StoreSchemaTooNewError);
    });
  });
});
