/**
 * Channel digest history store (COMM-558-HISTORY, slice S1).
 *
 * Backed by the `channel_digest_history`, `channel_head` and `channel_observers`
 * tables (schema migration 19). A channel is the stream of platform digests
 * behind one floating tag; see `deriveChannelKey()` in `app/model/channel-key.ts`.
 *
 * Order is first observation (`seq`), never the image's own `created` stamp,
 * which the publisher controls. A digest seen again at head (a rollback, a
 * republish of old content) moves the head pointer but mints no new entry and
 * does not count as a new successor. The head, the digest every live observer
 * runs and everything inside the retention window are kept, so a prune never
 * silently resets a live count.
 *
 * Pruning and orphan collection run inside the same transaction as the write
 * that triggers them; there is no scheduler. Rows are not rewritten when
 * nothing changed and they were touched within the last day.
 */
import { resolveChannelEntryCap, resolveChannelRetentionMs } from '../model/channel-key.js';
import { MS_PER_DAY } from '../model/maturity-policy.js';
import type { Database, Row } from './db/driver.js';

/** A touch older than this is rewritten even when nothing else changed. */
const STALE_TOUCH_MS = MS_PER_DAY;
/** A channel nobody has observed for this long is dropped, with its history. */
const ORPHAN_AFTER_MS = 14 * MS_PER_DAY;

export interface ChannelObservation {
  /** Platform manifest digest the tag resolved to. */
  digest: string;
  /** Digest of the manifest list the platform digest was picked from. */
  indexDigest?: string;
  created?: string;
  publishedAt?: string;
  publishedAtTrusted?: boolean;
  softwareVersion?: string;
}

export interface ChannelObserver {
  /** Stable identity of the reading container (`deriveContainerIdentityKey()`). */
  key: string;
  /** The platform digest the container runs now, when known. */
  anchorDigest?: string;
  needsEntries: number;
  needsDays: number;
}

export interface ChannelHistoryEntry {
  digest: string;
  seq: number;
  indexDigest?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  created?: string;
  publishedAt?: string;
  publishedAtTrusted: boolean;
  softwareVersion?: string;
}

export interface ChannelHistory {
  channelKey: string;
  headDigest: string;
  headSeq: number;
  lastScanAt: string;
  /** Oldest first. */
  entries: ChannelHistoryEntry[];
}

let db: Database | undefined;

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function rowToEntry(row: Row): ChannelHistoryEntry {
  return {
    digest: String(row.digest),
    seq: Number(row.seq),
    indexDigest: optionalString(row.index_digest),
    firstSeenAt: String(row.first_seen_at),
    lastSeenAt: String(row.last_seen_at),
    created: optionalString(row.created),
    publishedAt: optionalString(row.published_at),
    publishedAtTrusted: Number(row.published_at_trusted) === 1,
    softwareVersion: optionalString(row.software_version),
  };
}

function isStale(lastTouchedAt: string, nowMs: number): boolean {
  const touchedMs = Date.parse(lastTouchedAt);
  return !Number.isFinite(touchedMs) || nowMs - touchedMs >= STALE_TOUCH_MS;
}

/**
 * Wire the channel history store to the shared SQLite database. Schema creation
 * is the migration runner's job (`app/store/db/migrations.ts`).
 */
export function createCollections(database: Database): void {
  db = database;
}

function insertEntry(
  database: Database,
  channelKey: string,
  observation: ChannelObservation,
  nowIso: string,
): number {
  const maxSeq = Number(
    database
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM channel_digest_history WHERE channel_key = ?',
      )
      .get(channelKey)!.maxSeq,
  );
  const seq = maxSeq + 1;
  database
    .prepare(
      `INSERT INTO channel_digest_history
         (channel_key, digest, seq, index_digest, first_seen_at, last_seen_at, created,
          published_at, published_at_trusted, software_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      channelKey,
      observation.digest,
      seq,
      observation.indexDigest ?? null,
      nowIso,
      nowIso,
      observation.created ?? null,
      observation.publishedAt ?? null,
      observation.publishedAtTrusted === true ? 1 : 0,
      observation.softwareVersion ?? null,
    );
  return seq;
}

function recordHeadDigest(
  database: Database,
  channelKey: string,
  observation: ChannelObservation,
  nowIso: string,
  nowMs: number,
): void {
  const existing = database
    .prepare('SELECT * FROM channel_digest_history WHERE channel_key = ? AND digest = ?')
    .get(channelKey, observation.digest);
  const head = database.prepare('SELECT * FROM channel_head WHERE channel_key = ?').get(channelKey);
  const headChanged = head === undefined || head.head_digest !== observation.digest;

  let headSeq: number;
  if (existing === undefined) {
    headSeq = insertEntry(database, channelKey, observation, nowIso);
  } else {
    headSeq = Number(existing.seq);
    // A known digest keeps its first sighting: the day gate measures from it. Only the
    // fields a first observation may have lacked are filled in, and only when stale or
    // when the head moved back onto it.
    if (headChanged || isStale(String(existing.last_seen_at), nowMs)) {
      database
        .prepare(
          `UPDATE channel_digest_history SET
             last_seen_at = ?,
             index_digest = COALESCE(index_digest, ?),
             created = COALESCE(created, ?),
             published_at = COALESCE(published_at, ?),
             published_at_trusted = MAX(published_at_trusted, ?),
             software_version = COALESCE(software_version, ?)
           WHERE channel_key = ? AND digest = ?`,
        )
        .run(
          nowIso,
          observation.indexDigest ?? null,
          observation.created ?? null,
          observation.publishedAt ?? null,
          observation.publishedAtTrusted === true ? 1 : 0,
          observation.softwareVersion ?? null,
          channelKey,
          observation.digest,
        );
    }
  }

  if (headChanged || isStale(String(head?.last_scan_at), nowMs)) {
    database
      .prepare(
        `INSERT INTO channel_head (channel_key, head_digest, head_seq, last_scan_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
           head_digest = excluded.head_digest,
           head_seq = excluded.head_seq,
           last_scan_at = excluded.last_scan_at`,
      )
      .run(channelKey, observation.digest, headSeq, nowIso);
  }
}

function recordObserver(
  database: Database,
  channelKey: string,
  observer: ChannelObserver,
  nowIso: string,
  nowMs: number,
): void {
  const existing = database
    .prepare('SELECT * FROM channel_observers WHERE channel_key = ? AND observer_key = ?')
    .get(channelKey, observer.key);
  const anchor = observer.anchorDigest ?? null;
  const unchanged =
    existing !== undefined &&
    (optionalString(existing.anchor_digest) ?? null) === anchor &&
    Number(existing.needs_entries) === observer.needsEntries &&
    Number(existing.needs_days) === observer.needsDays &&
    !isStale(String(existing.last_seen_at), nowMs);
  if (unchanged) {
    return;
  }
  database
    .prepare(
      `INSERT INTO channel_observers
         (channel_key, observer_key, anchor_digest, needs_entries, needs_days, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel_key, observer_key) DO UPDATE SET
         anchor_digest = excluded.anchor_digest,
         needs_entries = excluded.needs_entries,
         needs_days = excluded.needs_days,
         last_seen_at = excluded.last_seen_at`,
    )
    .run(channelKey, observer.key, anchor, observer.needsEntries, observer.needsDays, nowIso);
}

/**
 * Drop entries past the per-channel cap or the age cap, never the head and never an
 * anchor a live observer still points at.
 */
function pruneChannel(database: Database, channelKey: string, nowMs: number): void {
  const observers = database
    .prepare(
      'SELECT anchor_digest, needs_entries, needs_days FROM channel_observers WHERE channel_key = ?',
    )
    .all(channelKey);
  const cap = resolveChannelEntryCap(
    Math.max(0, ...observers.map((observer) => Number(observer.needs_entries))),
  );
  const retentionMs = resolveChannelRetentionMs(
    Math.max(0, ...observers.map((observer) => Number(observer.needs_days))),
  );
  const head = database
    .prepare('SELECT head_digest FROM channel_head WHERE channel_key = ?')
    .get(channelKey)!;
  // recordHeadDigest ran in the same transaction, so the channel always has a head row.
  const protectedDigests = new Set<string>([String(head.head_digest)]);
  for (const observer of observers) {
    const anchor = optionalString(observer.anchor_digest);
    if (anchor) {
      protectedDigests.add(anchor);
    }
  }

  const entries = database
    .prepare('SELECT digest, seq, first_seen_at FROM channel_digest_history WHERE channel_key = ?')
    .all(channelKey);
  const maxSeq = Math.max(0, ...entries.map((entry) => Number(entry.seq)));
  const remove = database.prepare(
    'DELETE FROM channel_digest_history WHERE channel_key = ? AND digest = ?',
  );
  for (const entry of entries) {
    const digest = String(entry.digest);
    if (protectedDigests.has(digest)) {
      continue;
    }
    const overCap = Number(entry.seq) <= maxSeq - cap;
    const firstSeenMs = Date.parse(String(entry.first_seen_at));
    const overAge = nowMs - firstSeenMs > retentionMs;
    if (overCap || overAge) {
      remove.run(channelKey, digest);
    }
  }
}

/**
 * Forget observers nobody refreshed for two weeks, then every channel left with no
 * observer and no scan in that time. Checked at write time, so an idle install never
 * pays for it.
 */
function collectOrphans(database: Database, nowMs: number): void {
  const cutoffIso = new Date(nowMs - ORPHAN_AFTER_MS).toISOString();
  database.prepare('DELETE FROM channel_observers WHERE last_seen_at < ?').run(cutoffIso);
  const orphans = database
    .prepare(
      `SELECT channel_key FROM channel_head
       WHERE last_scan_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM channel_observers
           WHERE channel_observers.channel_key = channel_head.channel_key
         )`,
    )
    .all(cutoffIso);
  for (const orphan of orphans) {
    const channelKey = String(orphan.channel_key);
    database.prepare('DELETE FROM channel_digest_history WHERE channel_key = ?').run(channelKey);
    database.prepare('DELETE FROM channel_head WHERE channel_key = ?').run(channelKey);
  }
}

/**
 * Record what a floating tag resolved to on this scan, on behalf of one observing
 * container. A no-op when the store has not been initialised yet, so a scan never
 * fails because the durable store is not wired up (unit tests that only exercise
 * the watcher).
 */
export function recordObservation(
  channelKey: string,
  observation: ChannelObservation,
  observer: ChannelObserver,
  nowMs: number = Date.now(),
): void {
  const database = db;
  if (!database) {
    return;
  }
  const nowIso = new Date(nowMs).toISOString();
  database.transaction(() => {
    recordHeadDigest(database, channelKey, observation, nowIso, nowMs);
    recordObserver(database, channelKey, observer, nowIso, nowMs);
    pruneChannel(database, channelKey, nowMs);
    collectOrphans(database, nowMs);
  });
}

/** The recorded history of one channel, oldest entry first, or undefined when there is none. */
export function getChannelHistory(channelKey: string): ChannelHistory | undefined {
  if (!db) {
    return undefined;
  }
  const head = db.prepare('SELECT * FROM channel_head WHERE channel_key = ?').get(channelKey);
  if (!head) {
    return undefined;
  }
  const entries = db
    .prepare('SELECT * FROM channel_digest_history WHERE channel_key = ? ORDER BY seq ASC')
    .all(channelKey)
    .map(rowToEntry);
  return {
    channelKey,
    headDigest: String(head.head_digest),
    headSeq: Number(head.head_seq),
    lastScanAt: String(head.last_scan_at),
    entries,
  };
}

/** Exposed for tests to reset module state between cases. */
export function clearCollectionForTesting(): void {
  db = undefined;
}
