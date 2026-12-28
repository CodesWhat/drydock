/**
 * Image build store (schema migration 26): builds, their log and their pushes.
 *
 * Status changes are guarded on the status they start from, so only one of the
 * things that can end a build (completion, cancel, timeout, shutdown) wins.
 */
import { markerText, planTrim, type TrimCaps } from '../image-builds/log-trim.js';
import { canonicalName } from '../image-builds/reference.js';
import {
  ACTIVE_STATUSES,
  type BuildPush,
  type BuildRecord,
  type BuildStatus,
  type BuildStep,
  type JournalEvent,
  LIMITS,
  type LogLine,
  type StepState,
} from '../image-builds/types.js';
import type { Database, Row } from './db/driver.js';

let db: Database | undefined;

type Kind = 'text' | 'number' | 'boolean' | 'json';

const BUILD_COLUMNS: { [Key in keyof BuildRecord]: readonly [column: string, kind: Kind] } = {
  id: ['id', 'text'],
  hostId: ['host_id', 'text'],
  hostName: ['host_name', 'text'],
  builder: ['builder', 'text'],
  sourceType: ['source_type', 'text'],
  dockerfile: ['dockerfile', 'text'],
  files: ['files', 'json'],
  gitUrl: ['git_url', 'text'],
  gitRef: ['git_ref', 'text'],
  gitSubdirectory: ['git_subdir', 'text'],
  dockerfilePath: ['dockerfile_path', 'text'],
  gitCommit: ['git_commit', 'text'],
  tag: ['tag', 'text'],
  target: ['target', 'text'],
  noCache: ['no_cache', 'boolean'],
  pull: ['pull', 'boolean'],
  argNames: ['arg_names', 'json'],
  argValues: ['arg_values', 'json'],
  rememberArgs: ['remember_args', 'boolean'],
  secretNames: ['secret_names', 'json'],
  gitAuth: ['git_auth', 'boolean'],
  parentId: ['parent_id', 'text'],
  replaceImageId: ['replace_image_id', 'text'],
  status: ['status', 'text'],
  error: ['error', 'text'],
  errorLines: ['error_lines', 'json'],
  imageId: ['image_id', 'text'],
  imageSize: ['image_size', 'number'],
  tagState: ['tag_state', 'text'],
  tagCurrentImageId: ['tag_current_image_id', 'text'],
  steps: ['steps', 'json'],
  bases: ['bases', 'json'],
  actor: ['actor', 'text'],
  startedAt: ['started_at', 'text'],
  finishedAt: ['finished_at', 'text'],
  lastSeq: ['last_seq', 'number'],
  trimmedSeq: ['trimmed_seq', 'number'],
  logBytes: ['log_bytes', 'number'],
  logLines: ['log_lines', 'number'],
  logTruncated: ['log_truncated', 'boolean'],
};

const PUSH_COLUMNS: { [Key in keyof BuildPush]: string } = {
  id: 'id',
  buildId: 'build_id',
  registryId: 'registry_id',
  destination: 'destination',
  status: 'status',
  digest: 'digest',
  error: 'error',
  actor: 'actor',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
};

const ACTIVE_SQL = ACTIVE_STATUSES.map((status) => `'${status}'`).join(', ');
const BUILD_INTERRUPTED = 'Drydock stopped before the build finished';
const PUSH_INTERRUPTED =
  'Drydock stopped before the push finished. The registry may or may not have the image';

function requireDatabase(): Database {
  if (!db) {
    throw new Error('image builds collection not initialized');
  }
  return db;
}

export function createCollections(database: Database): void {
  db = database;
}

/** Exposed for tests to reset module state between cases. */
export function clearCollectionForTesting(): void {
  db = undefined;
}

function encode(kind: Kind, value: unknown): string | number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (kind === 'json') {
    return JSON.stringify(value);
  }
  return kind === 'boolean' ? Number(value) : (value as string | number);
}

function decode(kind: Kind, value: unknown): unknown {
  if (value === null) {
    return null;
  }
  if (kind === 'json') {
    return JSON.parse(String(value));
  }
  return kind === 'boolean' ? value === 1 : value;
}

function rowToBuild(row: Row): BuildRecord {
  return Object.fromEntries(
    Object.entries(BUILD_COLUMNS).map(([key, [column, kind]]) => [key, decode(kind, row[column])]),
  ) as unknown as BuildRecord;
}

function rowToPush(row: Row): BuildPush {
  return Object.fromEntries(
    Object.entries(PUSH_COLUMNS).map(([key, column]) => [key, row[column]]),
  ) as unknown as BuildPush;
}

export function insertBuild(build: BuildRecord): void {
  const entries = Object.entries(BUILD_COLUMNS);
  requireDatabase()
    .prepare(
      `INSERT INTO image_builds (${entries.map(([, [column]]) => column).join(', ')})
       VALUES (${entries.map(() => '?').join(', ')})`,
    )
    .run(...entries.map(([key, [, kind]]) => encode(kind, build[key as keyof BuildRecord])));
}

export function getBuild(id: string): BuildRecord | undefined {
  const row = requireDatabase().prepare('SELECT * FROM image_builds WHERE id = ?').get(id);
  return row && rowToBuild(row);
}

export function listBuilds(limit: number, offset: number) {
  const database = requireDatabase();
  const builds = database
    .prepare('SELECT * FROM image_builds ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?')
    .all(limit, offset)
    .map(rowToBuild);
  const { total } = database.prepare('SELECT COUNT(*) AS total FROM image_builds').get() as Row;
  return { builds, total: Number(total) };
}

/** Every build, newest first. History is capped, so this stays small. */
export function listAllBuilds(): BuildRecord[] {
  return listBuilds(-1, 0).builds;
}

function writeBuild(
  id: string,
  patch: Partial<BuildRecord>,
  from?: readonly BuildStatus[],
): BuildRecord | undefined {
  const entries = Object.entries(patch) as [keyof BuildRecord, unknown][];
  const guard = from ? ` AND status IN (${from.map(() => '?').join(', ')})` : '';
  const row = requireDatabase()
    .prepare(
      `UPDATE image_builds SET ${entries.map(([key]) => `${BUILD_COLUMNS[key][0]} = ?`).join(', ')}
       WHERE id = ?${guard} RETURNING *`,
    )
    .get(
      ...entries.map(([key, value]) => encode(BUILD_COLUMNS[key][1], value)),
      id,
      ...(from ?? []),
    );
  return row && rowToBuild(row);
}

export function updateBuild(id: string, patch: Partial<BuildRecord>): BuildRecord | undefined {
  return writeBuild(id, patch);
}

/** Change a build's status only while it is in one of `from`. */
export function transitionBuild(
  id: string,
  from: readonly BuildStatus[],
  patch: Partial<BuildRecord> & { status: BuildStatus },
): BuildRecord | undefined {
  return writeBuild(id, patch, from);
}

export function insertPush(push: BuildPush): void {
  const entries = Object.entries(PUSH_COLUMNS);
  requireDatabase()
    .prepare(
      `INSERT INTO image_build_pushes (${entries.map(([, column]) => column).join(', ')})
       VALUES (${entries.map(() => '?').join(', ')})`,
    )
    .run(...entries.map(([key]) => push[key as keyof BuildPush]));
}

export function listPushes(buildId: string): BuildPush[] {
  return requireDatabase()
    .prepare('SELECT * FROM image_build_pushes WHERE build_id = ? ORDER BY started_at, rowid')
    .all(buildId)
    .map(rowToPush);
}

export function transitionPush(
  id: string,
  from: readonly BuildStatus[],
  patch: Partial<BuildPush> & { status: BuildStatus },
): BuildPush | undefined {
  const entries = Object.entries(patch) as [keyof BuildPush, string | null][];
  const row = requireDatabase()
    .prepare(
      `UPDATE image_build_pushes SET ${entries.map(([key]) => `${PUSH_COLUMNS[key]} = ?`).join(', ')}
       WHERE id = ? AND status IN (${from.map(() => '?').join(', ')}) RETURNING *`,
    )
    .get(...entries.map(([, value]) => value), id, ...from);
  return row && rowToPush(row);
}

/** Delete a build's history. Refused (false) while it or one of its pushes is running. */
export function deleteBuild(id: string): boolean {
  const database = requireDatabase();
  return database.transaction(() => {
    const busy = database
      .prepare(
        `SELECT 1 FROM image_builds WHERE id = ? AND status IN (${ACTIVE_SQL})
         UNION ALL SELECT 1 FROM image_build_pushes WHERE build_id = ? AND status IN (${ACTIVE_SQL})`,
      )
      .get(id, id);
    if (busy) {
      return false;
    }
    database.prepare('DELETE FROM image_build_log WHERE build_id = ?').run(id);
    database.prepare('DELETE FROM image_build_pushes WHERE build_id = ?').run(id);
    return database.prepare('DELETE FROM image_builds WHERE id = ?').run(id).changes === 1;
  });
}

function rowToEvent(row: Row): JournalEvent {
  return {
    seq: Number(row.seq),
    at: String(row.at),
    kind: row.kind as JournalEvent['kind'],
    step: row.step as string | null,
    stream: row.stream as JournalEvent['stream'],
    text: row.text as string | null,
    data: row.data as string | null,
  };
}

export function eventToLogLine(event: JournalEvent): LogLine {
  return {
    seq: event.seq,
    at: event.at,
    step: event.step,
    stream: event.stream as LogLine['stream'],
    text: event.text as string,
    ...(event.data === null ? {} : { omitted: JSON.parse(event.data).omitted as number }),
  };
}

export function listEvents(buildId: string, afterSeq: number): JournalEvent[] {
  return requireDatabase()
    .prepare('SELECT * FROM image_build_log WHERE build_id = ? AND seq > ? ORDER BY seq')
    .all(buildId, afterSeq)
    .map(rowToEvent);
}

export function listLogLines(buildId: string): LogLine[] {
  return requireDatabase()
    .prepare("SELECT * FROM image_build_log WHERE build_id = ? AND kind = 'log' ORDER BY seq")
    .all(buildId)
    .map((row) => eventToLogLine(rowToEvent(row)));
}

function countLog(database: Database, buildId: string) {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS lines, COALESCE(SUM(length(CAST(text AS BLOB))), 0) AS bytes
       FROM image_build_log WHERE build_id = ? AND kind = 'log'`,
    )
    .get(buildId) as Row;
  return { logLines: Number(row.lines), logBytes: Number(row.bytes) };
}

function trimBuildLog(
  database: Database,
  buildId: string,
  states: ReadonlyMap<string, StepState>,
  caps: TrimCaps | undefined,
): void {
  const rows = database
    .prepare(
      `SELECT seq, step, length(CAST(text AS BLOB)) AS bytes, data
       FROM image_build_log WHERE build_id = ? AND kind = 'log' ORDER BY seq`,
    )
    .all(buildId)
    .map((row) => ({
      seq: Number(row.seq),
      step: row.step as string | null,
      bytes: Number(row.bytes),
      omitted: row.data === null ? 0 : (JSON.parse(String(row.data)).omitted as number),
    }));
  const plan = planTrim(rows, states, caps);
  if (!plan) {
    return;
  }
  const remove = database.prepare('DELETE FROM image_build_log WHERE build_id = ? AND seq = ?');
  for (const seq of plan.remove) {
    remove.run(buildId, seq);
  }
  const mark = database.prepare(
    `UPDATE image_build_log SET stream = 'system', text = ?, data = ? WHERE build_id = ? AND seq = ?`,
  );
  for (const { seq, omitted } of plan.markers) {
    mark.run(markerText(omitted), JSON.stringify({ omitted }), buildId, seq);
  }
  markTrimmed(buildId, Math.max(...plan.remove, ...plan.markers.map((marker) => marker.seq)));
}

/**
 * Write one batch of events in one transaction, with the step list as it stands,
 * and trim the log back under its cap.
 */
export function appendEvents(
  buildId: string,
  events: readonly JournalEvent[],
  steps: readonly BuildStep[],
  lastSeq: number,
  caps?: TrimCaps,
): void {
  const database = requireDatabase();
  database.transaction(() => {
    const insert = database.prepare(
      `INSERT INTO image_build_log (build_id, seq, at, kind, step, stream, text, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const event of events) {
      insert.run(
        buildId,
        event.seq,
        event.at,
        event.kind,
        event.step,
        event.stream,
        event.text,
        event.data,
      );
    }
    trimBuildLog(database, buildId, new Map(steps.map((step) => [step.id, step.state])), caps);
    writeBuild(buildId, { steps: [...steps], lastSeq, ...countLog(database, buildId) });
  });
}

/** Record that rows up to `seq` were dropped before they reached the table. */
export function markTrimmed(buildId: string, seq: number): void {
  requireDatabase()
    .prepare(
      'UPDATE image_builds SET trimmed_seq = MAX(trimmed_seq, ?), log_truncated = 1 WHERE id = ?',
    )
    .run(seq, buildId);
}

/** Drop the logs of the oldest finished builds until all logs fit the budget. */
export function enforceLogBudget(budget: number = LIMITS.totalLogBytes): void {
  const database = requireDatabase();
  database.transaction(() => {
    const builds = listAllBuilds();
    let total = builds.reduce((sum, build) => sum + build.logBytes, 0);
    for (const build of builds.reverse()) {
      if (total <= budget) {
        return;
      }
      if (ACTIVE_STATUSES.includes(build.status) || build.logLines <= 1) {
        continue;
      }
      const text = markerText(build.logLines);
      database.prepare('DELETE FROM image_build_log WHERE build_id = ?').run(build.id);
      database
        .prepare(
          `INSERT INTO image_build_log (build_id, seq, at, kind, stream, text, data)
           VALUES (?, ?, ?, 'log', 'system', ?, ?)`,
        )
        .run(
          build.id,
          build.lastSeq,
          build.startedAt,
          text,
          JSON.stringify({ omitted: build.logLines }),
        );
      writeBuild(build.id, {
        logLines: 1,
        logBytes: Buffer.byteLength(text),
        logTruncated: true,
        trimmedSeq: build.lastSeq,
      });
      total -= build.logBytes - Buffer.byteLength(text);
    }
  });
}

/**
 * Keep the newest `keep` builds. A running build and the newest successful build
 * of every destination tag on each host are never pruned.
 */
export function pruneHistory(keep: number, reserved: ReadonlySet<string> = new Set()): number {
  const seen = new Set<string>();
  let removed = 0;
  for (const [index, build] of listAllBuilds().entries()) {
    const destination = JSON.stringify([build.hostId, canonicalName(build.tag)]);
    const newestSuccess = build.status === 'succeeded' && !seen.has(destination);
    if (newestSuccess) {
      seen.add(destination);
    }
    if (index >= keep && !newestSuccess && !reserved.has(build.id) && deleteBuild(build.id)) {
      removed += 1;
    }
  }
  return removed;
}

/**
 * Startup recovery: nothing that was running survived the restart, and a push is
 * never repeated.
 */
export function recoverInterrupted(now: string): { builds: number; pushes: number } {
  const database = requireDatabase();
  return database.transaction(() => {
    const builds = database
      .prepare(
        `UPDATE image_builds SET status = 'interrupted', error = ?, finished_at = ?
         WHERE status IN (${ACTIVE_SQL})`,
      )
      .run(BUILD_INTERRUPTED, now).changes;
    const pushes = database
      .prepare(
        `UPDATE image_build_pushes SET status = 'interrupted', error = ?, finished_at = ?
         WHERE status IN (${ACTIVE_SQL})`,
      )
      .run(PUSH_INTERRUPTED, now).changes;
    return { builds: Number(builds), pushes: Number(pushes) };
  });
}
