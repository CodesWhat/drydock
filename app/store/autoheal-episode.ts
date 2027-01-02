import joi from 'joi';
import logger from '../log/index.js';
import type { Database } from './db/driver.js';
import { writeStoreMetadata } from './db/import.js';

export interface AutohealEpisodeRecord {
  containerId: string;
  watcher: string;
  agent?: string;
  attempts: number;
  lastRestartAt?: number;
  nextCheckAt: number;
  gaveUp: boolean;
}

const PREFIX = 'autoheal-episode:';
const log = logger.child({ component: 'autoheal.store' });
const recordSchema = joi.object<AutohealEpisodeRecord>({
  containerId: joi.string().required(),
  watcher: joi.string().required(),
  agent: joi.string(),
  attempts: joi.number().integer().min(0).required(),
  lastRestartAt: joi.number().integer().min(0),
  nextCheckAt: joi.number().integer().min(0).required(),
  gaveUp: joi.boolean().required(),
});

let db: Database | undefined;

export function createCollections(database: Database | undefined): void {
  db = database;
}

export function episodeKey(identity: { id: string; watcher: string; agent?: string }): string {
  return JSON.stringify([identity.agent || '', identity.watcher, identity.id]);
}

export function saveEpisode(key: string, record: AutohealEpisodeRecord): void {
  if (db) {
    writeStoreMetadata(db, PREFIX + key, JSON.stringify(record));
  }
}

export function deleteEpisode(key: string): void {
  db?.prepare('DELETE FROM store_metadata WHERE key = ?').run(PREFIX + key);
}

export function listEpisodes(): AutohealEpisodeRecord[] {
  const rows = db
    ?.prepare('SELECT key, value FROM store_metadata WHERE key GLOB ?')
    .all(`${PREFIX}*`);
  return (rows ?? []).flatMap(({ key, value }) => {
    try {
      const parsed: unknown = JSON.parse(String(value));
      const record = joi.attempt(parsed, recordSchema, { convert: false });
      if (
        key ===
        PREFIX +
          episodeKey({ id: record.containerId, watcher: record.watcher, agent: record.agent })
      ) {
        return [record];
      }
    } catch {
      // Each entry is independent; leave an invalid row unused and recover the others.
    }
    log.warn('Ignoring an invalid saved auto-heal episode');
    return [];
  });
}
