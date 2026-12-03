/**
 * Basic credential fingerprints.
 *
 * Remembers, per local subject, a digest of the configured password hash the
 * last time the server started, so a later start can tell the hash was
 * rotated and end that account's sessions. Backed by the generic
 * `store_metadata` key/value table (see `mqtt-hass.ts` for the same choice), so
 * it needs no schema migration. The hash itself is never stored, only a sha256
 * of it under a fixed domain string.
 */

import { createHash } from 'node:crypto';
import type { Database } from './db/driver.js';
import { readStoreMetadata, writeStoreMetadata } from './db/import.js';

export const CREDENTIAL_FINGERPRINT_KEY_PREFIX = 'basic-credential-fingerprint';

const FINGERPRINT_DOMAIN = 'drydock:basic-credential-fingerprint:v1';

let db: Database | undefined;

export function createCollections(database: Database): void {
  db = database;
}

function requireDb(): Database {
  if (!db) {
    throw new Error('Credential fingerprint store is not initialised');
  }
  return db;
}

function getKey(subjectId: string): string {
  return `${CREDENTIAL_FINGERPRINT_KEY_PREFIX}:${subjectId}`;
}

/** Hex sha256 of a fixed domain string and the trimmed configured hash. */
export function computeCredentialFingerprint(configuredHash: string): string {
  return createHash('sha256')
    .update(`${FINGERPRINT_DOMAIN}\0${configuredHash.trim()}`, 'utf8')
    .digest('hex');
}

/** The fingerprint recorded for the subject, or undefined when none was. */
export function getCredentialFingerprint(subjectId: string): string | undefined {
  return readStoreMetadata(requireDb(), getKey(subjectId));
}

export function setCredentialFingerprint(subjectId: string, fingerprint: string): void {
  writeStoreMetadata(requireDb(), getKey(subjectId), fingerprint);
}
