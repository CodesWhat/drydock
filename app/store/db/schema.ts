/**
 * The v1.8 store schema (roadmap 7-STORE, slice 1).
 *
 * Two rules decide what is a column and what is JSON, per spec section 2.1:
 *
 * 1. A field becomes a column when the code queries, filters, sorts or
 *    individually patches it. Everything else lives inside a JSON TEXT column.
 * 2. Opaque blobs the store is documented never to inspect are TEXT holding
 *    JSON and are never indexed: `notification_outbox.payload`,
 *    `ui_preferences.preferences`,
 *    `update_policy_retention_cache.update_policy_overrides`,
 *    `update_operations.container_snapshot` and
 *    `update_operations.portainer_recovery`.
 *
 * Every table is STRICT. A type mistake becomes an error at write time instead
 * of a silently coerced value, which is exactly the class of bug the JSON store
 * could not catch at all.
 *
 * Booleans are INTEGER 0/1, timestamps are ISO-8601 TEXT except where the
 * current record already carries epoch milliseconds, which stay INTEGER.
 */

/**
 * Owned by the migration runner rather than by the initial migration, because
 * the runner has to read it before it knows whether the initial migration ran.
 */
export const SCHEMA_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL,
  note       TEXT
) STRICT;
`;

/** Key/value bookkeeping that is not schema versioning: the import marker lives here. */
const STORE_METADATA_SQL = `
CREATE TABLE store_metadata (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`;

const SINGLETON_TABLES_SQL = `
CREATE TABLE app_info (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  name    TEXT NOT NULL,
  version TEXT NOT NULL
) STRICT;

-- update_mode is nullable on purpose: app/store/settings.ts's boot-time
-- normalise-and-rewrite treats a row whose update_mode was never set the same
-- way it treated a LokiJS document with no updateMode field, so existing
-- installations that predate the global update-mode setting still land on
-- 'auto' rather than the newer, safer 'manual' default. Every write through
-- settings.ts fills the column in, so NULL is only ever observed on a row a
-- collection importer wrote straight from a legacy document that lacked it.
CREATE TABLE settings (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  internetless_mode INTEGER NOT NULL DEFAULT 0,
  update_mode       TEXT
) STRICT;

CREATE TABLE secrets (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  session_secret TEXT
) STRICT;
`;

const CONTAINERS_SQL = `
CREATE TABLE containers (
  id                          TEXT PRIMARY KEY,
  identity_key                TEXT NOT NULL,
  name                        TEXT NOT NULL,
  display_name                TEXT NOT NULL,
  display_icon                TEXT,
  status                      TEXT NOT NULL,
  health                      TEXT,
  watcher                     TEXT NOT NULL,
  agent                       TEXT,
  update_available            INTEGER NOT NULL DEFAULT 0,
  update_kind                 TEXT,
  update_detected_at          TEXT,
  first_seen_at               TEXT,
  maturity_gate_pending_since TEXT,
  image_name                  TEXT NOT NULL,
  image_tag_value             TEXT NOT NULL,
  image_digest_value          TEXT,
  error_message               TEXT,
  security_state_hash         TEXT,
  image                       TEXT NOT NULL,
  result                      TEXT,
  update_kind_detail          TEXT,
  security                    TEXT,
  update_policy               TEXT,
  update_policy_declarative   TEXT,
  update_policy_overrides     TEXT,
  update_policy_sources       TEXT,
  update_rollback             TEXT,
  details                     TEXT,
  labels                      TEXT,
  link_config                 TEXT,
  tag_config                  TEXT,
  trigger_config              TEXT
  -- source_repo, current_release_notes: added by migration 4 (roadmap
  -- 7-STORE slice 8) rather than here, since this table's rows already
  -- existed under this initial migration's version by the time the gap was
  -- found. See db/migrations.ts.
) STRICT;

CREATE INDEX containers_identity_key ON containers(identity_key);
CREATE INDEX containers_watcher_status ON containers(watcher, status);
CREATE INDEX containers_update_available ON containers(update_available)
  WHERE update_available = 1;
CREATE INDEX containers_name ON containers(name);
`;

const UPDATE_OPERATIONS_SQL = `
CREATE TABLE update_operations (
  id                        TEXT PRIMARY KEY,
  container_identity_key    TEXT,
  container_id              TEXT,
  container_name            TEXT NOT NULL,
  new_container_id          TEXT,
  old_container_id          TEXT,
  old_name                  TEXT,
  temp_name                 TEXT,
  status                    TEXT NOT NULL,
  phase                     TEXT NOT NULL,
  kind                      TEXT,
  batch_id                  TEXT,
  queue_position            INTEGER,
  queue_total               INTEGER,
  trigger_name              TEXT,
  agent                     TEXT,
  watcher                   TEXT,
  from_version              TEXT,
  to_version                TEXT,
  target_image              TEXT,
  rollback_reason           TEXT,
  last_error                TEXT,
  skipped_dependency_reason TEXT,
  blocking_container_id     TEXT,
  blocking_operation_id     TEXT,
  cancel_requested          INTEGER NOT NULL DEFAULT 0,
  old_container_was_running INTEGER,
  old_container_stopped     INTEGER,
  helper_lifecycle_owner    TEXT,
  finalize_secret_hash      TEXT,
  created_at                TEXT NOT NULL,
  updated_at                TEXT NOT NULL,
  completed_at              TEXT,
  recovered_at              TEXT,
  container_snapshot        TEXT,
  portainer_recovery        TEXT
) STRICT;

CREATE INDEX update_operations_identity_status
  ON update_operations(container_identity_key, status);
CREATE INDEX update_operations_container_id ON update_operations(container_id);
CREATE INDEX update_operations_batch_id ON update_operations(batch_id);
CREATE INDEX update_operations_status_updated_at ON update_operations(status, updated_at);
`;

const HISTORY_TABLES_SQL = `
CREATE TABLE audit (
  id                     TEXT PRIMARY KEY,
  timestamp              TEXT NOT NULL,
  timestamp_ms           INTEGER NOT NULL,
  action                 TEXT NOT NULL,
  container_name         TEXT NOT NULL,
  container_identity_key TEXT,
  container_image        TEXT,
  from_version           TEXT,
  to_version             TEXT,
  update_kind            TEXT,
  semver_diff            TEXT,
  trigger_name           TEXT,
  status                 TEXT NOT NULL,
  details                TEXT
) STRICT;

CREATE INDEX audit_timestamp ON audit(timestamp_ms DESC);
CREATE INDEX audit_action_timestamp ON audit(action, timestamp_ms DESC);

CREATE TABLE backups (
  id                     TEXT PRIMARY KEY,
  container_identity_key TEXT,
  container_name         TEXT NOT NULL,
  container_id           TEXT,
  image_name             TEXT NOT NULL,
  image_tag              TEXT NOT NULL,
  image_digest           TEXT,
  timestamp              TEXT NOT NULL,
  trigger_name           TEXT NOT NULL
) STRICT;

CREATE INDEX backups_identity_time ON backups(container_identity_key, timestamp DESC);
`;

const APPROVALS_SQL = `
CREATE TABLE approvals (
  id                     TEXT PRIMARY KEY,
  schema_version         INTEGER NOT NULL,
  container_id           TEXT NOT NULL,
  container_identity_key TEXT NOT NULL,
  container_name         TEXT NOT NULL,
  watcher                TEXT NOT NULL,
  agent                  TEXT,
  image                  TEXT NOT NULL,
  from_ref               TEXT NOT NULL,
  to_ref                 TEXT NOT NULL,
  candidate_ref          TEXT NOT NULL,
  update_kind            TEXT NOT NULL,
  semver_diff            TEXT NOT NULL,
  release_notes_url      TEXT,
  scan_critical          INTEGER,
  scan_high              INTEGER,
  scan_medium            INTEGER,
  scan_low               INTEGER,
  scan_unknown           INTEGER,
  scan_at                TEXT,
  created_at             TEXT NOT NULL,
  created_at_ms          INTEGER NOT NULL,
  decision               TEXT NOT NULL,
  decided_at             TEXT,
  decided_by             TEXT,
  decision_note          TEXT,
  deferred_until         TEXT,
  operation_id           TEXT,
  outcome                TEXT,
  resolved_at            TEXT,
  resolution             TEXT,
  UNIQUE (container_id, candidate_ref)
) STRICT;

CREATE INDEX approvals_decision_created_at ON approvals(decision, created_at_ms);
`;

const CREDENTIAL_TABLES_SQL = `
CREATE TABLE api_keys (
  key_id         TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  name           TEXT NOT NULL,
  secret_hash    TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  created_by     TEXT NOT NULL,
  parent_key_id  TEXT,
  expires_at     TEXT,
  rate_limit_max INTEGER,
  last_used_at   TEXT,
  revoked_at     TEXT,
  revoked_by     TEXT
) STRICT;

CREATE INDEX api_keys_parent_key_id ON api_keys(parent_key_id);

CREATE TABLE api_key_scope (
  key_id TEXT NOT NULL REFERENCES api_keys(key_id) ON DELETE CASCADE,
  scope  TEXT NOT NULL,
  PRIMARY KEY (key_id, scope)
) STRICT;

CREATE INDEX api_key_scope_scope ON api_key_scope(scope);

CREATE TABLE agent_keys (
  key_id     TEXT PRIMARY KEY,
  pubkey     TEXT NOT NULL,
  label      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE TABLE name_bindings (
  agent_name   TEXT PRIMARY KEY,
  key_id       TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL
) STRICT;

CREATE INDEX name_bindings_key_id ON name_bindings(key_id);
`;

const NOTIFICATION_TABLES_SQL = `
CREATE TABLE notification_rules (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 0,
  bell_enabled   INTEGER NOT NULL DEFAULT 0,
  bell_threshold TEXT NOT NULL
) STRICT;

CREATE TABLE notification_rule_trigger (
  rule_id    TEXT NOT NULL REFERENCES notification_rules(id) ON DELETE CASCADE,
  trigger_id TEXT NOT NULL,
  ordinal    INTEGER NOT NULL,
  PRIMARY KEY (rule_id, trigger_id)
) STRICT;

CREATE INDEX notification_rule_trigger_trigger_id ON notification_rule_trigger(trigger_id);

CREATE TABLE notification_rule_template (
  rule_id    TEXT NOT NULL REFERENCES notification_rules(id) ON DELETE CASCADE,
  trigger_id TEXT NOT NULL,
  field      TEXT NOT NULL,
  value      TEXT NOT NULL,
  PRIMARY KEY (rule_id, trigger_id, field)
) STRICT;

CREATE TABLE notification_history (
  key                    TEXT PRIMARY KEY,
  trigger_id             TEXT NOT NULL,
  container_identity_key TEXT NOT NULL,
  event_kind             TEXT NOT NULL,
  result_hash            TEXT NOT NULL,
  notified_at            TEXT NOT NULL
) STRICT;

CREATE INDEX notification_history_trigger_id ON notification_history(trigger_id);
CREATE INDEX notification_history_identity_key
  ON notification_history(container_identity_key);

CREATE TABLE notification_outbox (
  id              TEXT PRIMARY KEY,
  event_name      TEXT NOT NULL,
  trigger_id      TEXT NOT NULL,
  container_id    TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL,
  next_attempt_at TEXT NOT NULL,
  status          TEXT NOT NULL,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  delivered_at    TEXT,
  failed_at       TEXT,
  payload         TEXT NOT NULL
) STRICT;

CREATE INDEX notification_outbox_status_next_attempt
  ON notification_outbox(status, next_attempt_at);
CREATE INDEX notification_outbox_trigger_id ON notification_outbox(trigger_id);
CREATE INDEX notification_outbox_delivered_at ON notification_outbox(delivered_at);
CREATE INDEX notification_outbox_failed_at ON notification_outbox(failed_at);
`;

const CACHE_AND_SESSION_TABLES_SQL = `
CREATE TABLE ui_preferences (
  username       TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  preferences    TEXT NOT NULL,
  updated_at     TEXT NOT NULL
) STRICT;

CREATE TABLE update_lifecycle_cache (
  cache_key                   TEXT PRIMARY KEY,
  update_detected_at          TEXT NOT NULL,
  first_seen_at               TEXT,
  maturity_gate_pending_since TEXT,
  result_signature            TEXT NOT NULL,
  expires_at                  INTEGER NOT NULL
) STRICT;

CREATE INDEX update_lifecycle_cache_expires_at ON update_lifecycle_cache(expires_at);

CREATE TABLE update_policy_retention_cache (
  cache_key               TEXT PRIMARY KEY,
  update_policy_overrides TEXT,
  expires_at              INTEGER NOT NULL
) STRICT;

CREATE INDEX update_policy_retention_cache_expires_at
  ON update_policy_retention_cache(expires_at);

CREATE TABLE sessions (
  sid        TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  data       TEXT NOT NULL
) STRICT;

CREATE INDEX sessions_expires ON sessions(expires_at);
`;

/**
 * TOTP two-factor storage (spec 11.1.2, slice 1), created by a later migration
 * rather than the initial schema. Seeds are stored AES-GCM encrypted and
 * recovery codes only as SHA-256 digests; nothing here holds a usable secret.
 *
 * totp_subject_versions is a fourth table beyond the spec's three. A subject's
 * factor version must keep counting through removal (a removed factor leaves no
 * row), otherwise a session minted before the removal would match version 0
 * again. It holds one integer per subject and no secret.
 */
export const TOTP_TABLES_SQL = `
CREATE TABLE totp_factors (
  factor_id             TEXT PRIMARY KEY,
  schema_version        INTEGER NOT NULL,
  subject_id            TEXT NOT NULL UNIQUE,
  provider_id           TEXT NOT NULL,
  username              TEXT NOT NULL,
  factor_version        INTEGER NOT NULL,
  encryption_key_id     TEXT NOT NULL,
  secret_nonce          TEXT NOT NULL,
  secret_ciphertext     TEXT NOT NULL,
  secret_auth_tag       TEXT NOT NULL,
  algorithm             TEXT NOT NULL,
  digits                INTEGER NOT NULL,
  period_seconds        INTEGER NOT NULL,
  allowed_skew_steps    INTEGER NOT NULL,
  created_at            TEXT NOT NULL,
  activated_at          TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  last_accepted_counter INTEGER,
  recovery_generation   INTEGER NOT NULL
) STRICT;

CREATE TABLE totp_enrollments (
  enrollment_id           TEXT PRIMARY KEY,
  schema_version          INTEGER NOT NULL,
  subject_id              TEXT NOT NULL UNIQUE,
  provider_id             TEXT NOT NULL,
  username                TEXT NOT NULL,
  expected_factor_version INTEGER NOT NULL,
  replaces_factor_id      TEXT,
  encryption_key_id       TEXT NOT NULL,
  secret_nonce            TEXT NOT NULL,
  secret_ciphertext       TEXT NOT NULL,
  secret_auth_tag         TEXT NOT NULL,
  created_at              TEXT NOT NULL,
  expires_at              TEXT NOT NULL
) STRICT;

CREATE TABLE totp_recovery_codes (
  code_id        TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  factor_id      TEXT NOT NULL REFERENCES totp_factors(factor_id) ON DELETE CASCADE,
  subject_id     TEXT NOT NULL,
  generation     INTEGER NOT NULL,
  code_digest    TEXT NOT NULL CHECK (length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*'),
  created_at     TEXT NOT NULL,
  used_at        TEXT,
  UNIQUE (factor_id, generation, code_digest)
) STRICT;

CREATE INDEX totp_recovery_codes_factor_generation_used
  ON totp_recovery_codes(factor_id, generation, used_at);

CREATE TABLE totp_subject_versions (
  subject_id     TEXT PRIMARY KEY,
  factor_version INTEGER NOT NULL
) STRICT;
`;

/** Migration 11: which username a subject version row belongs to. */
export const TOTP_SUBJECT_USERNAME_SQL = `
ALTER TABLE totp_subject_versions ADD COLUMN username TEXT;

UPDATE totp_subject_versions
   SET username = (
     SELECT totp_factors.username FROM totp_factors
      WHERE totp_factors.subject_id = totp_subject_versions.subject_id
   );

CREATE INDEX totp_subject_versions_username
  ON totp_subject_versions(username, factor_version);
`;

/**
 * Migration 12: per-subject state a session or a guess has to be judged
 * against, kept beside the subject's version so one read answers both.
 *
 * sessions_not_before (epoch ms): a session issued before it is refused. A
 * recovery login sets it, so revoking the subject's other sessions is
 * something the validator enforces and not only a delete a late write can
 * undo. factor_failures and factor_locked_until: wrong second-factor proofs
 * since the last successful one, and the end of the current escalating lock
 * (epoch ms, 0 for none). Both survive a restart and are cleared only by a
 * successful proof.
 */
export const TOTP_SUBJECT_STATE_SQL = `
ALTER TABLE totp_subject_versions ADD COLUMN sessions_not_before INTEGER NOT NULL DEFAULT 0;
ALTER TABLE totp_subject_versions ADD COLUMN factor_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE totp_subject_versions ADD COLUMN factor_locked_until INTEGER NOT NULL DEFAULT 0;
`;

/**
 * Migration 13: wrong confirmation codes counted against a pending enrollment.
 * The seed of an enrollment is what a confirmation guesses at, so the count
 * lives on its row and goes when the row does. Rows written before this
 * migration start from zero.
 */
export const TOTP_ENROLLMENT_FAILURES_SQL = `
ALTER TABLE totp_enrollments ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0;
`;

/** Every table TOTP_TABLES_SQL creates. */
export const TOTP_TABLES: readonly string[] = [
  'totp_enrollments',
  'totp_factors',
  'totp_recovery_codes',
  'totp_subject_versions',
];

/** Everything the initial migration creates, `schema_migrations` excepted. */
export const INITIAL_SCHEMA_SQL = [
  STORE_METADATA_SQL,
  SINGLETON_TABLES_SQL,
  CONTAINERS_SQL,
  UPDATE_OPERATIONS_SQL,
  HISTORY_TABLES_SQL,
  APPROVALS_SQL,
  CREDENTIAL_TABLES_SQL,
  NOTIFICATION_TABLES_SQL,
  CACHE_AND_SESSION_TABLES_SQL,
  // Stryker disable next-line StringLiteral: every SQL block starts and ends with a newline, so the separator is redundant
].join('\n');

/** Every table the initial migration creates, in no particular order. */
export const INITIAL_SCHEMA_TABLES: readonly string[] = [
  'agent_keys',
  'api_key_scope',
  'api_keys',
  'app_info',
  'approvals',
  'audit',
  'backups',
  'containers',
  'name_bindings',
  'notification_history',
  'notification_outbox',
  'notification_rule_template',
  'notification_rule_trigger',
  'notification_rules',
  'secrets',
  'sessions',
  'settings',
  'store_metadata',
  'ui_preferences',
  'update_lifecycle_cache',
  'update_operations',
  'update_policy_retention_cache',
];

/**
 * Migration 15: who performed the action that produced an audit row. NULL means
 * the system itself (schedulers, auto-updates, agent-reported events) and every
 * row written before this column existed.
 */
export const AUDIT_ACTOR_SQL = `
ALTER TABLE audit ADD COLUMN actor TEXT;
CREATE INDEX audit_actor_timestamp ON audit(actor, timestamp_ms DESC);
`;

/**
 * Migration 18: the role the actor held when the row was written, so the audit
 * log can still say what authority acted after a later role change. NULL means
 * no role applied (the system, an API key, whose scopes are its authority) and
 * every row written before this column existed.
 */
export const AUDIT_ACTOR_ROLE_SQL = `
ALTER TABLE audit ADD COLUMN actor_role TEXT;
`;

/**
 * Migration 19: the digest history behind floating tags (COMM-558-HISTORY).
 *
 * A channel is the stream of platform digests behind one floating tag at one
 * registry. `channel_digest_history` is that stream in first-observation order
 * (`seq`), `channel_head` points at the digest the tag resolved to last time,
 * and `channel_observers` records which containers read the channel and which
 * digest each one runs, so pruning never drops an anchor a live container still
 * points at and an abandoned channel can be dropped after a quiet period.
 * Nothing here is keyed by container: two containers on one tag share one
 * history, and it outlives a recreate.
 */
export const CHANNEL_DIGEST_HISTORY_SQL = `
CREATE TABLE channel_digest_history (
  channel_key          TEXT NOT NULL,
  digest               TEXT NOT NULL,
  seq                  INTEGER NOT NULL CHECK (seq >= 1),
  index_digest         TEXT,
  first_seen_at        TEXT NOT NULL,
  last_seen_at         TEXT NOT NULL,
  created              TEXT,
  published_at         TEXT,
  published_at_trusted INTEGER NOT NULL DEFAULT 0,
  software_version     TEXT,
  PRIMARY KEY (channel_key, digest)
) STRICT;
CREATE UNIQUE INDEX channel_digest_history_seq ON channel_digest_history(channel_key, seq);

CREATE TABLE channel_head (
  channel_key  TEXT PRIMARY KEY,
  head_digest  TEXT NOT NULL,
  head_seq     INTEGER NOT NULL CHECK (head_seq >= 1),
  last_scan_at TEXT NOT NULL
) STRICT;

CREATE TABLE channel_observers (
  channel_key     TEXT NOT NULL,
  observer_key    TEXT NOT NULL,
  anchor_digest   TEXT,
  needs_entries   INTEGER NOT NULL CHECK (needs_entries >= 0),
  needs_days      INTEGER NOT NULL CHECK (needs_days >= 0),
  last_seen_at    TEXT NOT NULL,
  PRIMARY KEY (channel_key, observer_key)
) STRICT;
CREATE INDEX channel_observers_last_seen ON channel_observers(last_seen_at);
`;

/**
 * Migration 20: admin-minted Portwing edge enrollment codes (`dd:enroll`).
 *
 * `code_hash` is base64(sha256(secret half of the code)); the plaintext exists
 * once, in the response that minted it. `consumed_*` records which key and agent
 * name used the code so a spent row stays readable as an audit trail, and
 * `expiry_recorded_at` marks the expiry audit row as written so each lapsed code
 * is audited exactly once.
 */
export const AGENT_ENROLLMENT_CODES_SQL = `
CREATE TABLE agent_enrollment_codes (
  code_id            TEXT PRIMARY KEY,
  code_hash          TEXT NOT NULL,
  label              TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  created_by         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  revoked_at         TEXT,
  revoked_by         TEXT,
  consumed_at        TEXT,
  consumed_key_id    TEXT,
  consumed_agent_name TEXT,
  expiry_recorded_at TEXT
) STRICT;

CREATE INDEX agent_enrollment_codes_expires_at ON agent_enrollment_codes(expires_at);
`;

/**
 * Migration 21: database-backed local users (RBAC S8a).
 *
 * `username_key` is the lowercased username and carries the uniqueness, so two
 * names that differ only in case cannot coexist. `username` keeps the spelling
 * the admin typed and never changes after creation: a stored user's TOTP subject
 * is derived from it. `password_hash` is an argon2id PHC string and is never
 * returned by the API.
 */
export const USERS_SQL = `
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL,
  username_key  TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('viewer','operator','admin')),
  disabled      INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
) STRICT;
`;

/**
 * Migration 22: audit rows a key revocation still owes.
 *
 * The row is written in the same transaction that revokes, and deleted only once
 * the `api-key-revoked` audit event is stored, so a failed audit insert leaves
 * the work behind for the next revocation to replay instead of losing it behind
 * a key that is already revoked. `revoked_key_ids` is a JSON array of the key
 * ids that call revoked. There is no foreign key to `api_keys`: pruning a
 * revoked key must not erase an audit it never got to write.
 */
export const API_KEY_REVOCATION_AUDIT_SQL = `
CREATE TABLE api_key_revocation_audit (
  id              INTEGER PRIMARY KEY,
  key_id          TEXT NOT NULL,
  revoked_by      TEXT NOT NULL,
  revoked_key_ids TEXT NOT NULL,
  revoked_at      TEXT NOT NULL
) STRICT;
`;

/**
 * Migration 23: optional resource restrictions on an API key (RBAC-SCOPE-KEYS).
 *
 * One row per allowlist entry, like `api_key_scope`, ordered by `rowid` so a
 * record reads back in the order it was minted with. `kind` is the dimension:
 * a request reaches a container only when, for every kind the key has rows
 * for, the container matches at least one of that kind's values. A key with no
 * rows is unrestricted, which is every key minted before this migration.
 */
export const API_KEY_RESTRICTIONS_SQL = `
CREATE TABLE api_key_restriction (
  key_id TEXT NOT NULL REFERENCES api_keys(key_id) ON DELETE CASCADE,
  kind   TEXT NOT NULL CHECK (kind IN ('agent', 'watcher', 'group')),
  value  TEXT NOT NULL,
  PRIMARY KEY (key_id, kind, value)
) STRICT;
`;

/**
 * Migration 24: OIDC identity keyed by issuer and subject (OIDC-SUBJECT-KEY).
 *
 * `username` is only the last name the IdP's claim gave this identity, so it is
 * mutable and may be NULL. A name is held by one identity per issuer: when the
 * IdP hands a name to a different subject, the new identity takes it and the
 * previous holder's copy is released (set NULL), so a lookup by name never
 * finds two rows at one issuer. What stays put is `id`: `ui_preferences` rows
 * for a linked identity are filed under `oidc:<id>`, never under the username.
 * Legacy `ui_preferences` rows keep their username key until a first login
 * links them, so this migration touches no existing row.
 */
export const OIDC_IDENTITIES_SQL = `
CREATE TABLE oidc_identities (
  id         TEXT PRIMARY KEY,
  issuer     TEXT NOT NULL CHECK (issuer <> ''),
  subject    TEXT NOT NULL CHECK (subject <> ''),
  username   TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (issuer, subject)
) STRICT;

CREATE UNIQUE INDEX oidc_identities_issuer_username
  ON oidc_identities(issuer, username) WHERE username IS NOT NULL;
CREATE INDEX oidc_identities_username ON oidc_identities(username);
`;

/**
 * Migration 25: API keys and audit rows follow an OIDC identity (OIDC-SUBJECT-KEY).
 *
 * `api_keys.created_by_name` keeps the username a key was minted under, for
 * display, once `created_by` names the identity (`user:oidc:<id>`) instead.
 * `audit.actor_identity_id` is the `oidc_identities.id` behind an OIDC actor,
 * next to the unchanged `actor` text. Both are NULL on every existing row.
 *
 * The data step moves a root key's owner from `user:<name>` to the identity
 * that name is linked to, only where the name is linked to exactly one identity
 * and no local user holds it. A name no identity holds yet stays as it is and
 * moves on that user's first OIDC login, and a local user's keys are never
 * touched. `substr(created_by, 6)` is the name after the 5-character `user:`.
 */
export const OIDC_KEY_OWNERS_SQL = `
ALTER TABLE api_keys ADD COLUMN created_by_name TEXT;
ALTER TABLE audit ADD COLUMN actor_identity_id TEXT;

UPDATE api_keys
   SET created_by_name = substr(created_by, 6),
       created_by = 'user:oidc:' || (
         SELECT identity.id FROM oidc_identities AS identity
          WHERE identity.username = substr(api_keys.created_by, 6)
       )
 WHERE parent_key_id IS NULL
   AND created_by LIKE 'user:%'
   AND created_by NOT LIKE 'user:oidc:%'
   AND (
     SELECT COUNT(*) FROM oidc_identities AS identity
      WHERE identity.username = substr(api_keys.created_by, 6)
   ) = 1
   AND NOT EXISTS (
     SELECT 1 FROM users WHERE users.username_key = lower(substr(api_keys.created_by, 6))
   );
`;

/**
 * Migration 26: image builds, their log and their pushes.
 *
 * `image_builds.arg_values` is only set when the request asked for it, and secret
 * values are never written anywhere: `secret_names` is what a rebuild needs to
 * ask for again. `image_build_log` holds log lines, step changes and status
 * changes under one per-build sequence, which is what a stream resumes from.
 * `trimmed_seq` is the newest sequence whose row was dropped by a cap, so a
 * reader further back than that has missed something.
 */
export const IMAGE_BUILDS_SQL = `
CREATE TABLE image_builds (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  host_name TEXT NOT NULL,
  builder TEXT NOT NULL CHECK (builder IN ('buildkit', 'classic')),
  source_type TEXT NOT NULL CHECK (source_type IN ('dockerfile', 'git')),
  dockerfile TEXT,
  files TEXT NOT NULL DEFAULT '[]',
  git_url TEXT,
  git_ref TEXT,
  git_subdir TEXT,
  dockerfile_path TEXT,
  git_commit TEXT,
  tag TEXT NOT NULL,
  target TEXT,
  no_cache INTEGER NOT NULL DEFAULT 0,
  pull INTEGER NOT NULL DEFAULT 0,
  arg_names TEXT NOT NULL DEFAULT '[]',
  arg_values TEXT,
  remember_args INTEGER NOT NULL DEFAULT 0,
  secret_names TEXT NOT NULL DEFAULT '[]',
  git_auth INTEGER NOT NULL DEFAULT 0,
  parent_id TEXT,
  replace_image_id TEXT,
  status TEXT NOT NULL CHECK (status IN
    ('queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted')),
  error TEXT,
  error_lines TEXT,
  image_id TEXT,
  image_size INTEGER,
  tag_state TEXT CHECK (tag_state IN ('tagged', 'conflict')),
  tag_current_image_id TEXT,
  steps TEXT NOT NULL DEFAULT '[]',
  bases TEXT NOT NULL DEFAULT '[]',
  actor TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  trimmed_seq INTEGER NOT NULL DEFAULT 0,
  log_bytes INTEGER NOT NULL DEFAULT 0,
  log_lines INTEGER NOT NULL DEFAULT 0,
  log_truncated INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX image_builds_started_at ON image_builds(started_at);

CREATE TABLE image_build_log (
  build_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('log', 'step', 'status')),
  step TEXT,
  stream TEXT CHECK (stream IN ('stdout', 'stderr', 'system')),
  text TEXT,
  data TEXT,
  PRIMARY KEY (build_id, seq)
) STRICT;

CREATE TABLE image_build_pushes (
  id TEXT PRIMARY KEY,
  build_id TEXT NOT NULL,
  registry_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted')),
  digest TEXT,
  error TEXT,
  actor TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE INDEX image_build_pushes_build ON image_build_pushes(build_id);
`;

/**
 * GPU monitoring. `gpu_alert_state`: a row is a firing alert. `gpu_history`: one
 * minute of one GPU, kept for 24 hours. `gpu_devices`: the GPUs seen in that time.
 */
export const GPU_MONITORING_SQL = `
CREATE TABLE gpu_alert_state (
  gpu_id   TEXT NOT NULL,
  metric   TEXT NOT NULL
             CHECK (metric IN ('utilization', 'memory', 'temperature', 'source', 'missing')),
  fired_at TEXT NOT NULL,
  PRIMARY KEY (gpu_id, metric)
) STRICT;

CREATE TABLE gpu_history (
  gpu_id           TEXT NOT NULL,
  minute           INTEGER NOT NULL,
  utilization_avg  REAL,
  utilization_peak REAL,
  memory_avg       REAL,
  memory_peak      REAL,
  temperature_avg  REAL,
  temperature_peak REAL,
  power_avg        REAL,
  power_peak       REAL,
  PRIMARY KEY (gpu_id, minute)
) STRICT, WITHOUT ROWID;

CREATE TABLE gpu_devices (
  gpu_id     TEXT PRIMARY KEY,
  source     TEXT NOT NULL,
  device_key TEXT NOT NULL,
  vendor     TEXT NOT NULL,
  gpu_index  INTEGER,
  uuid       TEXT,
  model      TEXT,
  last_seen  INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`;
