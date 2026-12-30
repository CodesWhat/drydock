/**
 * Versioned schema migrations for the v1.8 store (roadmap 7-STORE, slice 1).
 *
 * The runner is idempotent: it records every applied version in
 * `schema_migrations` and applies only the versions missing from that table, so
 * calling it on an already migrated database is a no-op. Each run happens in
 * one transaction, so a migration that throws part-way leaves the schema and
 * the bookkeeping row consistent with each other.
 */

import logger from '../../log/index.js';
import type { Database } from './driver.js';
import {
  AGENT_ENROLLMENT_CODES_SQL,
  API_KEY_RESTRICTIONS_SQL,
  API_KEY_REVOCATION_AUDIT_SQL,
  AUDIT_ACTOR_ROLE_SQL,
  AUDIT_ACTOR_SQL,
  CHANNEL_DIGEST_HISTORY_SQL,
  GPU_MONITORING_SQL,
  IMAGE_BUILDS_SQL,
  INITIAL_SCHEMA_SQL,
  OIDC_IDENTITIES_SQL,
  OIDC_KEY_OWNERS_SQL,
  SCHEMA_MIGRATIONS_TABLE_SQL,
  TOTP_ENROLLMENT_FAILURES_SQL,
  TOTP_SUBJECT_STATE_SQL,
  TOTP_SUBJECT_USERNAME_SQL,
  TOTP_TABLES_SQL,
  USERS_SQL,
} from './schema.js';

const log = logger.child({ component: 'store.db' });

export interface Migration {
  /** Strictly increasing. Never reused, never reordered, never edited once shipped. */
  version: number;
  note: string;
  sql: string;
}

/**
 * Spec 7.3 group policies. Named so the tests reference the number through this one
 * constant: a branch that lands another migration first renumbers this line only.
 */
export const GROUP_POLICIES_MIGRATION_VERSION = 8;

/** Spec 7.5 label-owned overrides. Always one past the group policies migration. */
export const LABEL_OVERRIDES_MIGRATION_VERSION = 9;

/** Spec 11.1.2 TOTP: factor, enrollment, recovery code and subject version tables. */
export const TOTP_MIGRATION_VERSION = 10;

/**
 * Follows the TOTP tables. Kept separate because migration 10 is already
 * published in an open PR and a shipped migration is never edited.
 */
export const TOTP_SUBJECT_USERNAME_MIGRATION_VERSION = 11;

/** Per-subject session revocation marker and second-factor failure state. */
export const TOTP_SUBJECT_STATE_MIGRATION_VERSION = 12;

/** Wrong confirmation codes counted per pending enrollment. */
export const TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION = 13;

export const AGENT_KEY_ROTATION_MIGRATION_VERSION = 14;

/** Nullable audit.actor column and its index (RBAC 14.4 audit attribution). */
export const AUDIT_ACTOR_MIGRATION_VERSION = 15;

/** Index on update_operations.new_container_id so the list endpoint's lookup stops scanning the table. */
export const UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION = 16;

/** ui_preferences.revision, the optimistic-concurrency counter for preference writes (PREF-REVISION). */
export const UI_PREFERENCES_REVISION_MIGRATION_VERSION = 17;

/** Nullable audit.actor_role column (RBAC audit attribution of the acting role). */
export const AUDIT_ACTOR_ROLE_MIGRATION_VERSION = 18;

/** Per-channel digest history behind floating tags (COMM-558-HISTORY). */
export const CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION = 19;

/** Admin-minted Portwing edge enrollment codes (dd:enroll controller side). */
export const AGENT_ENROLLMENT_CODES_MIGRATION_VERSION = 20;

/** Database-backed local users behind /api/v1/users (RBAC S8a). */
export const USERS_MIGRATION_VERSION = 21;

/** Audit rows an API key revocation still owes, replayed until they are written. */
export const API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION = 22;

/** Optional agent, watcher and group allowlists on API keys (RBAC-SCOPE-KEYS). */
export const API_KEY_RESTRICTIONS_MIGRATION_VERSION = 23;

/** OIDC users identified by (issuer, subject) instead of username (OIDC-SUBJECT-KEY). */
export const OIDC_IDENTITIES_MIGRATION_VERSION = 24;

/** API keys owned by an OIDC identity, and the audit actor's identity id (OIDC-SUBJECT-KEY). */
export const OIDC_KEY_OWNERS_MIGRATION_VERSION = 25;

/** Adds the `image_builds`, `image_build_log` and `image_build_pushes` tables. */
export const IMAGE_BUILDS_MIGRATION_VERSION = 26;

/** Adds GPU alert state, history and known devices. */
export const GPU_MONITORING_MIGRATION_VERSION = 27;

/** update_operations.replacement_never_started, so recovery keeps it across a restart. */
export const REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION = 28;

export const AGENT_OPERATION_ID_MIGRATION_VERSION = 29;

export const ROLLBACK_RECOVERY_MIGRATION_VERSION = 30;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    note: 'initial schema',
    sql: INITIAL_SCHEMA_SQL,
  },
  {
    version: 2,
    // findApprovalByOperationId (app/store/approval.ts) has always queried this
    // column; the initial schema (slice 1) shipped without an index for it,
    // deferred to slice 6, the point the approvals store actually moves onto
    // this table.
    note: 'index approvals.operation_id (roadmap 7-STORE slice 6)',
    sql: 'CREATE INDEX approvals_operation_id ON approvals(operation_id);',
  },
  {
    version: 3,
    // Eviction in app/store/container.ts reads Map insertion order as its
    // LRU for both caches, but a SELECT with no ORDER BY does not reproduce
    // that order across a restart, and an upsert (ON CONFLICT DO UPDATE)
    // never moves a row's rowid — so a just-refreshed entry could resurface
    // ahead of the row it should have outlived (roadmap 7-STORE slice 7
    // review fix). refresh_order is a monotonic counter each store module
    // bumps on every insert/refresh; rehydration orders by it instead of by
    // document order or expires_at, which only ever approximated refresh
    // order and ties on equal timestamps.
    note: 'add refresh_order to the lifecycle/retention caches for eviction-order fidelity (roadmap 7-STORE slice 7)',
    sql: `
ALTER TABLE update_lifecycle_cache ADD COLUMN refresh_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE update_policy_retention_cache ADD COLUMN refresh_order INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 4,
    // The initial schema (slice 1) planned the containers table ahead of the
    // collection actually moving onto it, and missed two Container fields
    // that are neither queried/filtered/sorted/patched (so a promoted column)
    // nor part of an existing grouped JSON column: `sourceRepo` (a plain
    // string) and `currentReleaseNotes` (a ContainerReleaseNotes object).
    // Both are nullable, so a plain ADD COLUMN needs no backfill.
    note: 'add containers.source_repo and containers.current_release_notes (roadmap 7-STORE slice 8)',
    sql: `
ALTER TABLE containers ADD COLUMN source_repo TEXT;
ALTER TABLE containers ADD COLUMN current_release_notes TEXT;
`,
  },
  {
    version: 5,
    // #1280: replicas of one compose service share the identity key a stash is
    // written under, so the key alone cannot say which replica the stashed policy
    // came from. The canonical container name tells them apart. It is a column
    // rather than part of update_policy_overrides because that column is an opaque
    // policy blob (spec section 2.1, rule 2) applied to the replacement as-is.
    // Nullable: rows written before this migration have no name, which
    // app/store/container.ts reads as a legacy entry.
    note: 'add update_policy_retention_cache.container_name (#1280)',
    sql: 'ALTER TABLE update_policy_retention_cache ADD COLUMN container_name TEXT;',
  },
  {
    version: 6,
    // #1280: app/store/container.ts looks up a container's identity siblings with
    // `WHERE watcher = ? AND COALESCE(agent, '') = ? ORDER BY rowid`, on every
    // agent-owned insert that finds no retained policy. containers_watcher_status
    // only narrows that to the watcher name, which every agent's `local` watcher
    // shares, and then sorts. This index matches both terms exactly, and its
    // entries for one key are already in rowid order, so the lookup reads only
    // the rows of one watcher on one agent and needs no sort step.
    note: 'index containers by watcher and agent for the identity-sibling lookup (#1280)',
    sql: "CREATE INDEX containers_watcher_agent ON containers(watcher, COALESCE(agent, ''));",
  },
  {
    version: 7,
    // Spec 7.5 slice 1: the containers table shipped with no home for
    // `dependsOn`/`dependsOnSource`/`dependsOnAction`, so every read dropped
    // them and the dependency graph, list-view edges and batch waves saw no
    // edges. They are read together and never queried on their own, so they
    // share one grouped JSON column like trigger_config. Nullable: a row
    // written before this migration reads back with no dependencies until the
    // next watch cycle or event writes them.
    note: 'add containers.dependency_config (spec 7.5 slice 1)',
    sql: 'ALTER TABLE containers ADD COLUMN dependency_config TEXT;',
  },
  {
    version: GROUP_POLICIES_MIGRATION_VERSION,
    // Spec 7.3: one Drydock-owned policy per exact group name. group_name is a column
    // because the store looks policies up by it; BINARY collation keeps the match
    // case-sensitive and untrimmed, the #1251 group identity rule. The two bodies are
    // JSON ('{}' when empty) because nothing queries inside them. id is a random UUID,
    // the API path key, since group names are not URL-safe.
    //
    // containers.group_policy is the snapshot of the policy a container's last write
    // applied, NULL when none did. It lets a container response explain its effective
    // policy from one write, and lets startup reconciliation find drift without a join.
    note: 'add group_policies and containers.group_policy (spec 7.3 group policies)',
    sql: `
CREATE TABLE group_policies (
  id            TEXT PRIMARY KEY,
  group_name    TEXT NOT NULL UNIQUE,
  revision      INTEGER NOT NULL CHECK (revision >= 1),
  update_policy TEXT NOT NULL,
  actions       TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL
) STRICT;
ALTER TABLE containers ADD COLUMN group_policy TEXT;
`,
  },
  {
    version: LABEL_OVERRIDES_MIGRATION_VERSION,
    // Spec 7.5: durable Drydock overrides of the label-owned container fields, one row per
    // container identity (deriveContainerIdentityKey over the canonical name, so every
    // Compose replica of a service shares a row and a recreate under a new Docker id
    // finds it again). Nothing expires: unlike the update-policy retention stash, a row
    // lives until someone resets it. fields is JSON and never '{}', the row being deleted
    // when its last field is removed. id is a random UUID, the API handle.
    //
    // containers.label_owned is the declared layer behind a container's effective
    // label-owned fields, plus where each effective value came from. NULL until an
    // override has ever applied to the row, and a NULL row's flat fields are pristine.
    note: 'add container_label_overrides and containers.label_owned (spec 7.5 label overrides)',
    sql: `
CREATE TABLE container_label_overrides (
  id         TEXT PRIMARY KEY,
  scope_key  TEXT NOT NULL UNIQUE,
  agent      TEXT NOT NULL DEFAULT '',
  watcher    TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('container', 'compose-service')),
  scope_name TEXT NOT NULL,
  fields     TEXT NOT NULL,
  revision   INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX container_label_overrides_watcher_agent ON container_label_overrides(watcher, agent);
ALTER TABLE containers ADD COLUMN label_owned TEXT;
`,
  },
  {
    version: TOTP_MIGRATION_VERSION,
    // Spec 11.1.2 slice 1: encrypted TOTP seeds, pending enrollments, hashed
    // recovery codes and the per-subject version counter. Inert until the
    // login and management slices use them.
    note: 'add TOTP factor, enrollment, recovery code and subject version tables (spec 11.1.2 slice 1)',
    sql: TOTP_TABLES_SQL,
  },
  {
    version: TOTP_SUBJECT_USERNAME_MIGRATION_VERSION,
    // Spec 11.1.2 slice 2: a legacy session names only a username, so whether
    // it is still good has to be answerable from stored rows alone, not from
    // which Basic providers happen to be registered right now. Rows written
    // before this migration take the username of their factor when one still
    // exists; a removed factor leaves NULL, which readers treat as unknown and
    // therefore stale.
    note: 'record the username on totp_subject_versions (spec 11.1.2 slice 2)',
    sql: TOTP_SUBJECT_USERNAME_SQL,
  },
  {
    version: TOTP_SUBJECT_STATE_MIGRATION_VERSION,
    // Spec 11.1.2 slice 3: a recovery login revokes older sessions by marker,
    // and wrong second-factor proofs are counted per subject and persisted.
    note: 'add session revocation marker and factor failure state to totp_subject_versions (spec 11.1.2 slice 3)',
    sql: TOTP_SUBJECT_STATE_SQL,
  },
  {
    version: TOTP_ENROLLMENT_FAILURES_MIGRATION_VERSION,
    // Spec 11.1.2 slice 4: a confirmation is a guess at the pending seed, so
    // wrong ones are counted on the enrollment and the fifth deletes it.
    note: 'add totp_enrollments.failed_attempts (spec 11.1.2 slice 4)',
    sql: TOTP_ENROLLMENT_FAILURES_SQL,
  },
  {
    version: AGENT_KEY_ROTATION_MIGRATION_VERSION,
    note: 'bind staged Portwing key replacements to their parent key and agent name',
    sql: `
      ALTER TABLE agent_keys ADD COLUMN rotation_parent_id TEXT REFERENCES agent_keys(key_id);
      ALTER TABLE agent_keys ADD COLUMN rotation_agent_name TEXT
        CHECK ((rotation_parent_id IS NULL AND rotation_agent_name IS NULL)
          OR (rotation_parent_id IS NOT NULL AND rotation_agent_name IS NOT NULL));
      CREATE UNIQUE INDEX agent_keys_pending_rotation ON agent_keys(rotation_parent_id)
        WHERE rotation_parent_id IS NOT NULL AND revoked_at IS NULL;
    `,
  },
  {
    version: AUDIT_ACTOR_MIGRATION_VERSION,
    note: 'add audit.actor and index it (RBAC 14.4 audit attribution)',
    sql: AUDIT_ACTOR_SQL,
  },
  {
    version: UPDATE_OPERATION_NEW_CONTAINER_ID_INDEX_MIGRATION_VERSION,
    note: 'index update_operations.new_container_id',
    sql: 'CREATE INDEX update_operations_new_container_id ON update_operations(new_container_id);',
  },
  {
    version: UI_PREFERENCES_REVISION_MIGRATION_VERSION,
    // Existing rows start at 1 so a stored record never shares revision 0 with "no record yet".
    note: 'add ui_preferences.revision for stale-write detection (PREF-REVISION)',
    sql: 'ALTER TABLE ui_preferences ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;',
  },
  {
    version: AUDIT_ACTOR_ROLE_MIGRATION_VERSION,
    note: 'add audit.actor_role (RBAC audit attribution of the acting role)',
    sql: AUDIT_ACTOR_ROLE_SQL,
  },
  {
    version: CHANNEL_DIGEST_HISTORY_MIGRATION_VERSION,
    // New tables with no legacy source, so there is no collection importer for them.
    note: 'add channel digest history, head and observer tables (COMM-558-HISTORY)',
    sql: CHANNEL_DIGEST_HISTORY_SQL,
  },
  {
    version: AGENT_ENROLLMENT_CODES_MIGRATION_VERSION,
    note: 'add agent_enrollment_codes for single-use Portwing edge enrollment (dd:enroll)',
    sql: AGENT_ENROLLMENT_CODES_SQL,
  },
  {
    version: USERS_MIGRATION_VERSION,
    note: 'add users for database-backed local accounts (RBAC S8a)',
    sql: USERS_SQL,
  },
  {
    version: API_KEY_REVOCATION_AUDIT_MIGRATION_VERSION,
    // New table with no legacy source, so there is no collection importer for it.
    note: 'add api_key_revocation_audit so a failed revocation audit is replayed, not lost',
    sql: API_KEY_REVOCATION_AUDIT_SQL,
  },
  {
    version: API_KEY_RESTRICTIONS_MIGRATION_VERSION,
    note: 'add api_key_restriction for agent, watcher and group allowlists on API keys (RBAC-SCOPE-KEYS)',
    sql: API_KEY_RESTRICTIONS_SQL,
  },
  {
    version: OIDC_IDENTITIES_MIGRATION_VERSION,
    // Adds the identity table only. Existing ui_preferences rows stay keyed by
    // username until a first OIDC login links them.
    note: 'add oidc_identities keyed by issuer and subject (OIDC-SUBJECT-KEY)',
    sql: OIDC_IDENTITIES_SQL,
  },
  {
    version: OIDC_KEY_OWNERS_MIGRATION_VERSION,
    note: 'own API keys and attribute audit rows by OIDC identity (OIDC-SUBJECT-KEY)',
    sql: OIDC_KEY_OWNERS_SQL,
  },
  {
    version: IMAGE_BUILDS_MIGRATION_VERSION,
    note: 'add image_builds, image_build_log and image_build_pushes (image builds)',
    sql: IMAGE_BUILDS_SQL,
  },
  {
    version: GPU_MONITORING_MIGRATION_VERSION,
    note: 'add GPU alert state, 24 hour history and known devices (GPU monitoring)',
    sql: GPU_MONITORING_SQL,
  },
  {
    version: REPLACEMENT_NEVER_STARTED_MIGRATION_VERSION,
    // Nullable: only recovery sets it, and an older row reads back as not known.
    note: 'add update_operations.replacement_never_started',
    sql: 'ALTER TABLE update_operations ADD COLUMN replacement_never_started INTEGER;',
  },
  {
    version: AGENT_OPERATION_ID_MIGRATION_VERSION,
    note: 'add update_operations.agent_operation_id for remote handoff recovery',
    sql: 'ALTER TABLE update_operations ADD COLUMN agent_operation_id TEXT;',
  },
  {
    version: ROLLBACK_RECOVERY_MIGRATION_VERSION,
    note: 'add update_operations.rollback_recovery for native rollback restart recovery',
    sql: 'ALTER TABLE update_operations ADD COLUMN rollback_recovery TEXT;',
  },
];

/**
 * Thrown when the database records a schema version this build has no migration
 * for: a newer Drydock migrated it. Running anyway could misread or corrupt rows
 * the newer schema reshaped, so the store refuses to open instead.
 */
export class StoreSchemaTooNewError extends Error {
  readonly databaseVersion: number;
  readonly supportedVersion: number;

  constructor(databaseVersion: number, supportedVersion: number, location?: string) {
    const where = location ? ` at ${location}` : '';
    super(
      `The store database${where} was migrated by a newer Drydock build: its schema is at version ${databaseVersion}, but this build only supports up to version ${supportedVersion}. ` +
        'Refusing to start so this older build cannot corrupt it. ' +
        'Start a Drydock build at least as new as the one that last ran, or stop Drydock and restore the snapshot taken before that migration ' +
        '(the dd.sqlite.pre-migration-* file next to the database, or a backup of the store directory), deleting any -wal and -shm files beside the restored database.',
    );
    this.name = 'StoreSchemaTooNewError';
    this.databaseVersion = databaseVersion;
    this.supportedVersion = supportedVersion;
  }
}

/**
 * Applied versions, after proving this build understands the database. Throws
 * `StoreSchemaTooNewError` when the highest applied version is above the
 * highest migration this build ships.
 */
export function assertSchemaSupported(
  db: Database,
  migrations: readonly Migration[] = MIGRATIONS,
  location?: string,
): number[] {
  const applied = getAppliedSchemaVersions(db);
  const databaseVersion = applied.at(-1) ?? 0;
  const supportedVersion = Math.max(0, ...migrations.map((migration) => migration.version));
  if (databaseVersion > supportedVersion) {
    throw new StoreSchemaTooNewError(databaseVersion, supportedVersion, location);
  }
  return applied;
}

/** Versions already recorded in `schema_migrations`, ascending. */
export function getAppliedSchemaVersions(db: Database): number[] {
  db.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
  return db
    .prepare('SELECT version FROM schema_migrations ORDER BY version')
    .all()
    .map((row) => Number(row.version));
}

/**
 * Bring `db` up to the latest schema version. Returns the versions applied by
 * this call, so a second call on the same database returns an empty array.
 */
export function migrate(db: Database, migrations: readonly Migration[] = MIGRATIONS): number[] {
  const applied = new Set(assertSchemaSupported(db, migrations));
  const pending = [...migrations]
    .sort((first, second) => first.version - second.version)
    .filter((migration) => !applied.has(migration.version));
  if (pending.length === 0) {
    return [];
  }

  return db.transaction(() => {
    const record = db.prepare(
      'INSERT INTO schema_migrations (version, applied_at, note) VALUES (?, ?, ?)',
    );
    const appliedAt = new Date().toISOString();
    const versions: number[] = [];
    for (const migration of pending) {
      db.exec(migration.sql);
      record.run(migration.version, appliedAt, migration.note);
      versions.push(migration.version);
      log.info(`Applied store schema migration ${migration.version} (${migration.note})`);
    }
    return versions;
  });
}
