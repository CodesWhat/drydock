import fs from 'node:fs';
import path from 'node:path';
import joi from 'joi';
import logger from '../log/index.js';
import { resolveConfiguredPath, resolveConfiguredPathWithinBase } from '../runtime/paths.js';
import { migrateInlineSboms } from '../security/sbom-migration.js';
import { createSbomStorage } from '../security/sbom-storage.js';
import { getErrorMessage } from '../util/error.js';
import {
  applyJournalMode,
  type Database,
  MEMORY_DATABASE_LOCATION,
  openDatabase,
  type Row,
} from './db/driver.js';
import { readStoreMetadata, runFirstStartImport, writeStoreMetadata } from './db/import.js';
import { COLLECTION_IMPORTERS } from './db/importers/index.js';
import { migrate } from './db/migrations.js';
import { prepareDatabaseForMigration } from './db/pre-migration.js';

const log = logger.child({ component: 'store' });

import { getPortwingAuthorizedKeysPath, getStoreConfiguration } from '../configuration/index.js';

import * as agentEnrollmentCodes from './agent-enrollment-codes.js';
import * as agentKeys from './agent-keys.js';
import * as apiKey from './api-key.js';
import * as app from './app.js';
import * as approval from './approval.js';
import * as audit from './audit.js';
import * as autohealEpisode from './autoheal-episode.js';
import * as backup from './backup.js';
import * as channelDigestHistory from './channel-digest-history.js';
import * as container from './container.js';
import * as credentialFingerprint from './credential-fingerprint.js';
import * as gpuAlertState from './gpu-alert-state.js';
import * as gpuHistory from './gpu-history.js';
import * as groupPolicy from './group-policy.js';
import * as imageBuild from './image-build.js';
import * as labelOverride from './label-override.js';
import * as mqttHass from './mqtt-hass.js';
import * as nameBindings from './name-bindings.js';
import * as notification from './notification.js';
import * as notificationHistory from './notification-history.js';
import * as notificationOutbox from './notification-outbox.js';
import * as notificationSilence from './notification-silence.js';
import * as oidcIdentity from './oidc-identity.js';
import * as secrets from './secrets.js';
import * as sessionStore from './session.js';
import * as settings from './settings.js';
import * as totp from './totp.js';
import * as uiPreferences from './ui-preferences.js';
import * as updateLifecycleCacheStore from './update-lifecycle-cache.js';
import * as updateOperation from './update-operation.js';
import * as updatePolicyRetentionCacheStore from './update-policy-retention-cache.js';
import * as users from './users.js';

// Store Configuration Schema
const configurationSchema = joi.object().keys({
  path: joi.string().default('/store'),
  file: joi.string().default('dd.json'),
  dbFile: joi.string().default('dd.sqlite'),
});

// Validate Configuration
const configurationToValidate = configurationSchema.validate(getStoreConfiguration() || {});
if (configurationToValidate.error) {
  throw configurationToValidate.error;
}
const configuration = configurationToValidate.value;

// The main database. On an agent, only update operations use a separate file.
// `configuration.file` (`dd.json`) is read once, on first start, by the
// importer below, then renamed to `dd.json.pre-1.8.bak` and never touched
// again.
let sqliteDb: Database | undefined;
let agentUpdatesDb: Database | undefined;
let isMemoryMode = false;
let storePathResolved: string | undefined;
let dbPathResolved: string | undefined;
let storeDirectoryResolved: string | undefined;
const STORE_DIRECTORY_MODE = 0o700;
const STORE_FILE_MODE = 0o600;
/** WAL adds these two sidecars alongside the database file itself. */
const SQLITE_SIDECAR_SUFFIXES = ['', '-wal', '-shm'] as const;
/** Internal bookkeeping tables, not a collection any caller of getDebugSnapshot() cares about. */
const DEBUG_SNAPSHOT_EXCLUDED_TABLES = new Set(['schema_migrations', 'store_metadata']);

// Permission tightening is hardening, not a functional requirement: some
// volume mounts (NFS/CIFS, non-root containers, certain volume drivers)
// reject chmod outright. Failing to tighten permissions there must warn and
// keep starting up, not crash — this is a regression from v1.6.0's
// unconditional chmodSync on the store directory (#874).
//
// EROFS is deliberately NOT in this set. The codes below mean the metadata
// operation was refused while writes to the volume can still succeed; EROFS
// means the filesystem itself is read-only, so SQLite's WAL sidecar creation
// fails on every subsequent write. Starting up there would leave a process
// that looks healthy and silently persists nothing, so it fails fast at boot
// with the real cause instead.
const RECOVERABLE_CHMOD_ERROR_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP']);

function enforceStoreDirectoryPermissions(storeDirectory: string): void {
  try {
    fs.chmodSync(storeDirectory, STORE_DIRECTORY_MODE);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !RECOVERABLE_CHMOD_ERROR_CODES.has(code)) {
      throw error;
    }
    log.warn(
      `Could not tighten permissions on store directory (${storeDirectory}): ${code}; continuing without enforced permissions`,
    );
  }
}

function enforceStorePermissions(storeDirectory: string, storePath: string): void {
  enforceStoreDirectoryPermissions(storeDirectory);
  try {
    fs.chmodSync(storePath, STORE_FILE_MODE);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // dd.json no longer exists once the first-start import has renamed it
      // to dd.json.pre-1.8.bak (or never existed on a fresh install); that is
      // the normal case from here on, not a failure.
      return;
    }
    if (!code || !RECOVERABLE_CHMOD_ERROR_CODES.has(code)) {
      throw error;
    }
    log.warn(
      `Could not tighten permissions on store file (${storePath}): ${code}; continuing without enforced permissions`,
    );
  }
}

/**
 * Apply the same 0600 contract `enforceStorePermissions` applies to `dd.json`
 * to `dd.sqlite` and its `-wal`/`-shm` sidecars. The sidecars come and go
 * with the journal mode — a rollback-journal fallback never creates them,
 * and a WAL checkpoint truncates but does not delete `-wal` — so a missing
 * one is tolerated exactly like a not-yet-written `dd.json`.
 */
function enforceSqliteFilePermissions(databasePath: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const target = `${databasePath}${suffix}`;
    try {
      fs.chmodSync(target, STORE_FILE_MODE);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        continue;
      }
      if (!code || !RECOVERABLE_CHMOD_ERROR_CODES.has(code)) {
        throw error;
      }
      log.warn(
        `Could not tighten permissions on store database file (${target}): ${code}; continuing without enforced permissions`,
      );
    }
  }
}

/**
 * Flush the SQLite WAL into `dd.sqlite` itself. Under `synchronous = NORMAL`
 * a committed transaction lives in the WAL without being guaranteed fsynced,
 * so this runs everywhere `save()` runs, which is every call site that used
 * to await LokiJS's `saveDatabase` before v1.8.
 */
function checkpointSqliteDatabase(): boolean {
  // TRUNCATE answers (busy, log, checkpointed) and the driver hands back the first
  // column. An open reader makes it answer busy = 1 instead of throwing, and the
  // WAL contents stay where they are.
  const busy = (sqliteDb as Database).pragma('wal_checkpoint', 'TRUNCATE');
  return Number(busy ?? 0) === 0;
}

/**
 * Marker in `store_metadata`: the #1523 compaction finished, so it never runs again.
 * v2 (the `*_KEY` names): a store that carries the v1 marker is scrubbed once more.
 */
const ENV_REDACTION_MARKER_KEY = 'env_redaction_at_rest_v2_completed';
const REDACTION_CHECKPOINT_ATTEMPTS = 3;
const REDACTION_CHECKPOINT_RETRY_DELAY_MS = 100;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Checkpoint until the WAL is truncated, retrying a busy answer a bounded number of times. */
function checkpointUntilNotBusy(): boolean {
  for (let attempt = 1; attempt <= REDACTION_CHECKPOINT_ATTEMPTS; attempt += 1) {
    if (checkpointSqliteDatabase()) {
      return true;
    }
    if (attempt < REDACTION_CHECKPOINT_ATTEMPTS) {
      sleepSync(REDACTION_CHECKPOINT_RETRY_DELAY_MS);
    }
  }
  return false;
}

/**
 * #1523: rows written before env redaction at rest still hold raw values. Rewrite
 * them, then compact so freed pages and the WAL stop holding them. The marker is
 * set only once VACUUM and a non-busy checkpoint both succeeded, so any failure
 * retries on the next start instead of leaving plaintext in freed pages.
 */
function redactStoredEnvAtRest(): void {
  const db = sqliteDb as Database;
  if (!isMemoryMode && readStoreMetadata(db, ENV_REDACTION_MARKER_KEY) !== undefined) {
    return;
  }
  try {
    const redactedEnv = container.redactStoredRuntimeEnv();
    updateOperation.redactStoredContainerSnapshots();
    if (isMemoryMode) {
      return;
    }
    if (redactedEnv.values > 0) {
      log.info(
        `Redacted ${redactedEnv.values} sensitive env values in ${redactedEnv.containers} containers`,
      );
    }
    db.exec('VACUUM');
    if (!checkpointUntilNotBusy()) {
      log.warn(
        'Could not truncate the store WAL after redacting env values (database busy); will retry on the next start',
      );
      return;
    }
    writeStoreMetadata(db, ENV_REDACTION_MARKER_KEY, new Date().toISOString());
  } catch (error: unknown) {
    log.warn(
      `Could not finish env redaction cleanup (${String(error)}); will retry on the next start`,
    );
  }
}

/**
 * v1.8 persisted credentials from a `user:pass@host` registry URL into
 * `image.registry.url`. Strip them from stored rows. Idempotent and cheap, so it
 * runs on every start (memory mode too) without a marker.
 */
function redactStoredRegistryUrlCredentials(): void {
  try {
    const { containers } = container.redactStoredRegistryUrls();
    if (containers > 0) {
      log.info(`Removed credentials from the registry URL of ${containers} stored containers`);
    }
  } catch (error: unknown) {
    log.warn(`Could not strip credentials from stored registry URLs (${String(error)})`);
  }
}

function createAgentUpdateCollections(storeDirectory: string): void {
  const databasePath = path.join(storeDirectory, 'agent-updates.sqlite');
  const previousUmask = process.umask(0o077);
  let database: Database | undefined;
  try {
    fs.mkdirSync(storeDirectory, { mode: STORE_DIRECTORY_MODE, recursive: true });
    // Setting WAL can rewrite a file header. Prove the journal can be read
    // and migrated before changing its journal mode.
    database = openDatabase(databasePath, { configureJournalMode: false });
    fs.accessSync(databasePath, fs.constants.W_OK);
    if (database.pragma('quick_check') !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }
    database.pragma('synchronous', 'FULL');
    prepareDatabaseForMigration(database, databasePath);
    migrate(database);
    applyJournalMode(database, databasePath);
    enforceStoreDirectoryPermissions(storeDirectory);
    enforceSqliteFilePermissions(databasePath);
    updateOperation.createCollections(database, { agent: true });
    agentUpdatesDb = database;
    return;
  } catch (error: unknown) {
    let reason = getErrorMessage(error);
    try {
      database?.close();
    } catch (closeError: unknown) {
      reason += `. Closing the database also failed with ${getErrorMessage(closeError)}`;
    }
    log.warn(
      `Could not open the agent update store at ${databasePath} (${reason}). Using memory, so an update interrupted by an agent restart will not be recovered.`,
    );
  } finally {
    process.umask(previousUmask);
  }
  updateOperation.createCollections(sqliteDb as Database, { agent: true });
}

function createCollections(agentStoreDirectory?: string): void {
  agentEnrollmentCodes.createCollections(sqliteDb as Database);
  users.createCollections(sqliteDb as Database);
  agentKeys.createCollections(sqliteDb as Database);
  apiKey.createCollections(sqliteDb as Database);
  app.createCollections(sqliteDb as Database);
  approval.createCollections(sqliteDb as Database);
  audit.createCollections(sqliteDb as Database);
  autohealEpisode.createCollections(sqliteDb);
  backup.createCollections(sqliteDb as Database);
  // COMM-558-HISTORY: digest history behind floating tags, written by the watcher scan.
  channelDigestHistory.createCollections(sqliteDb as Database);
  // Spec 7.3: every container write reads the group policy cache, so it is loaded before
  // anything below (startup repairs included) can write a container.
  gpuAlertState.createCollections(sqliteDb as Database);
  gpuHistory.createCollections(sqliteDb as Database);
  groupPolicy.createCollections(sqliteDb as Database);
  // Spec 7.5: likewise, every container write looks its label override scope up.
  labelOverride.createCollections(sqliteDb as Database);
  container.createCollections(sqliteDb as Database);
  // #556: the update-lifecycle-cache collection must exist before rehydration
  // repopulates container.ts's in-memory Map from it.
  updateLifecycleCacheStore.createCollections(sqliteDb as Database);
  container.rehydrateUpdateLifecycleCacheFromStore();
  // #565: same rationale as #556 above, for the update-policy retention cache —
  // the collection must exist before rehydration repopulates container.ts's
  // in-memory Map from it.
  updatePolicyRetentionCacheStore.createCollections(sqliteDb as Database);
  container.rehydrateUpdatePolicyRetentionCacheFromStore();
  nameBindings.createCollections(sqliteDb as Database);
  notification.createCollections(sqliteDb as Database);
  notificationHistory.createCollections(sqliteDb as Database);
  notificationOutbox.createCollections(sqliteDb as Database);
  notificationSilence.createCollections(sqliteDb as Database);
  oidcIdentity.createCollections(sqliteDb as Database);
  secrets.createCollections(sqliteDb as Database);
  sessionStore.createCollections(sqliteDb as Database);
  totp.createCollections(sqliteDb as Database);
  uiPreferences.createCollections(sqliteDb as Database);
  settings.createCollections(sqliteDb as Database);
  if (agentStoreDirectory) {
    createAgentUpdateCollections(agentStoreDirectory);
  } else {
    updateOperation.createCollections(sqliteDb as Database);
  }
  // roadmap 7-STORE slice 10 — MQTT identity cut one-shot marker.
  mqttHass.createCollections(sqliteDb as Database);
  credentialFingerprint.createCollections(sqliteDb as Database);
  imageBuild.createCollections(sqliteDb as Database);
  app.completeStartupInitialization();
  // Spec 7.3: after every collection and any first-start import, heal group-policy
  // snapshots a crash or a downgrade left stale. A no-op with zero policies.
  container.reconcileGroupPolicySnapshots();
  redactStoredRegistryUrlCredentials();
  redactStoredEnvAtRest();
}

async function migrateSbomsOffHeap(): Promise<void> {
  const storeDirectory = resolveConfiguredPath(configuration.path, {
    label: 'DD_STORE_PATH',
  });
  const report = await migrateInlineSboms({
    containers: container.getContainersRaw(),
    storage: createSbomStorage({ rootDir: storeDirectory }),
    persist: (updatedContainer) => {
      container.updateContainer(updatedContainer);
    },
  });
  if (report.migratedRecords > 0) {
    await save();
    log.info(
      `Migrated ${report.migratedDocuments} inline SBOM document(s) across ${report.migratedRecords} record(s)`,
    );
  }
  if (report.failures > 0) {
    log.warn(
      `Failed to migrate ${report.failures} SBOM record(s); inline data was preserved for retry`,
    );
  }
}

/**
 * Load authorized keys from DD_PORTWING_AUTHORIZED_KEYS if set.
 * Errors are logged and swallowed so a bad keys file does not abort startup.
 */
function loadAuthorizedKeysIfConfigured() {
  const keysPath = getPortwingAuthorizedKeysPath();
  if (!keysPath) {
    return;
  }
  try {
    agentKeys.loadAuthorizedKeysFile(keysPath);
  } catch (error: unknown) {
    log.warn(
      { path: keysPath, error: String(error) },
      'Failed to load DD_PORTWING_AUTHORIZED_KEYS — edge connections will require manual key registration',
    );
  }
}

/**
 * Init DB.
 * @param options
 * @returns {Promise<unknown>}
 */
export async function init(options: { memory?: boolean; agentUpdates?: boolean } = {}) {
  isMemoryMode = options.memory || false;
  const storeDirectory = resolveConfiguredPath(configuration.path, {
    label: 'DD_STORE_PATH',
  });
  const storePath = resolveConfiguredPathWithinBase(storeDirectory, configuration.file, {
    label: 'DD_STORE_FILE',
  });
  const dbPath = resolveConfiguredPathWithinBase(storeDirectory, configuration.dbFile, {
    label: 'DD_STORE_DB_FILE',
  });
  storePathResolved = storePath;
  dbPathResolved = dbPath;
  storeDirectoryResolved = storeDirectory;
  if (storePath === storeDirectory) {
    throw new Error('DD_STORE_FILE must reference a file path, not a directory');
  }

  if (!isMemoryMode) {
    // SQLite creates its `-wal` and `-shm` sidecars under the process umask.
    // A restrictive umask keeps every one of them owner-readable only.
    process.umask(0o077);
  }

  if (isMemoryMode) {
    agentUpdatesDb?.close();
    agentUpdatesDb = undefined;
    log.info('Init store in memory mode');
    sqliteDb = openDatabase(MEMORY_DATABASE_LOCATION);
    migrate(sqliteDb);
    createCollections(options.agentUpdates ? storeDirectory : undefined);
    loadAuthorizedKeysIfConfigured();
    return;
  }

  // Migrate from wud.json if dd.json doesn't exist yet
  const legacyPath = path.resolve(storeDirectory, 'wud.json');
  if (!fs.existsSync(storePath) && fs.existsSync(legacyPath)) {
    log.info(`Migrating store from ${legacyPath} to ${storePath}`);
    fs.renameSync(legacyPath, storePath);
  }

  log.info(`Load store from (${storePath})`);
  if (!fs.existsSync(storeDirectory)) {
    log.info(`Create folder ${storeDirectory}`);
    fs.mkdirSync(storeDirectory, { mode: STORE_DIRECTORY_MODE });
  }

  // First-start import (roadmap 7-STORE, slice 3): a database that already
  // exists is opened as-is and never re-imported, a fresh install with no
  // legacy dd.json creates an empty one, and an existing dd.json is imported
  // into the database before it is ever opened for real. dd.json is not read
  // or written again after this call returns.
  runFirstStartImport({
    storeDirectory,
    legacyStorePath: storePath,
    databasePath: dbPath,
    importers: COLLECTION_IMPORTERS,
  });
  sqliteDb = openDatabase(dbPath);
  prepareDatabaseForMigration(sqliteDb, dbPath);
  migrate(sqliteDb);
  enforceStorePermissions(storeDirectory, storePath);
  enforceSqliteFilePermissions(dbPath);
  createCollections();
  await migrateSbomsOffHeap();
  loadAuthorizedKeysIfConfigured();
}

export function isMemoryStore(): boolean {
  return isMemoryMode || !sqliteDb;
}

/**
 * Explicitly flush the SQLite WAL to disk.
 * No-op in memory mode.
 * @returns {Promise<void>}
 */
export async function save() {
  if (!sqliteDb || isMemoryMode) {
    return;
  }
  checkpointSqliteDatabase();
  // A persistent db and its resolved path/directory are initialized together in init().
  const persistentStorePath = storePathResolved as string;
  const persistentStoreDirectory = storeDirectoryResolved as string;
  const persistentDbPath = dbPathResolved as string;
  enforceSqliteFilePermissions(persistentDbPath);
  enforceStorePermissions(persistentStoreDirectory, persistentStorePath);
}

/**
 * Get configuration.
 * @returns {*}
 */
export function getConfiguration() {
  return configuration;
}

export interface StoreDebugCollectionStats {
  name: string;
  documents: number;
}

export interface StoreDebugSnapshot {
  memoryMode: boolean;
  path?: string;
  /** The SQLite database every collection reads and writes (roadmap 7-STORE, slice 11 removed the LokiJS instance it used to sit alongside). */
  sqlitePath?: string;
  collectionCount: number;
  documentCount: number;
  serializedBytes: number;
  lastPersistAt?: string;
  collections: StoreDebugCollectionStats[];
}

function listDebugSnapshotTableNames(database: Database): string[] {
  const rows = database
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  return rows
    .map((row) => String(row.name))
    .filter((name) => !DEBUG_SNAPSHOT_EXCLUDED_TABLES.has(name));
}

function getTableRowCount(database: Database, tableName: string): number {
  // tableName always comes from sqlite_schema itself (listDebugSnapshotTableNames),
  // never from caller input, so interpolating it into the query is safe.
  const row = database.prepare(`SELECT COUNT(*) AS count FROM "${tableName}"`).get() as Row;
  return Number(row.count);
}

function getDatabaseFileSize(database: Database): number {
  const pageCount = Number(database.pragma('page_count') ?? 0);
  const pageSize = Number(database.pragma('page_size') ?? 0);
  return pageCount * pageSize;
}

function getStoreLastPersistAt(): string | undefined {
  if (isMemoryMode || !dbPathResolved || !fs.existsSync(dbPathResolved)) {
    return undefined;
  }

  try {
    return fs.statSync(dbPathResolved).mtime.toISOString();
  } catch {
    return undefined;
  }
}

export function getDebugSnapshot(): StoreDebugSnapshot {
  if (!sqliteDb) {
    return {
      memoryMode: isMemoryMode,
      path: storePathResolved,
      sqlitePath: dbPathResolved,
      collectionCount: 0,
      documentCount: 0,
      serializedBytes: 0,
      lastPersistAt: getStoreLastPersistAt(),
      collections: [],
    };
  }

  const collections = listDebugSnapshotTableNames(sqliteDb).map((name) => ({
    name,
    documents: getTableRowCount(sqliteDb as Database, name),
  }));
  const documentCount = collections.reduce((total, stats) => total + stats.documents, 0);

  return {
    memoryMode: isMemoryMode,
    path: storePathResolved,
    sqlitePath: dbPathResolved,
    collectionCount: collections.length,
    documentCount,
    serializedBytes: getDatabaseFileSize(sqliteDb),
    lastPersistAt: getStoreLastPersistAt(),
    collections,
  };
}
