import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, vi } from 'vitest';
import { createMigratedMemoryDatabase } from '../../test/sqlite-db.js';
import { type Database, StoreError } from './driver.js';
import {
  IMPORT_FAILED_CODE,
  IMPORT_MARKER_KEY,
  importIntoDatabase,
  LEGACY_STORE_BACKUP_SUFFIX,
  readStoreMetadata,
  runFirstStartImport,
} from './import.js';
import { COLLECTION_IMPORTERS } from './importers/index.js';
import { LEGACY_STORE_UNREADABLE_CODE, parseLokiDatabase } from './loki-json.js';

vi.mock('../../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

const COLLECTION_NAMES = [...new Set(COLLECTION_IMPORTERS.map((importer) => importer.collection))];
const FIELD_NAMES = [
  'id',
  'name',
  'data',
  'key',
  'keyId',
  'secretHash',
  'scopes',
  'sid',
  'sess',
  'status',
  'image',
  'watcher',
  'agent',
  'username',
  'timestamp',
  'timestampMs',
  'createdAt',
  'updatedAt',
  'enabled',
  'triggers',
  'templates',
  'payload',
  'preferences',
  'sessionSecret',
  'version',
  'operationId',
  'containerName',
  'containerId',
  'schemaVersion',
  'expiresAt',
  'pubkey',
];

const scalarArb = fc.oneof(fc.string(), fc.integer(), fc.double(), fc.boolean(), fc.constant(null));
const valueArb = fc.oneof(scalarArb, fc.array(scalarArb, { maxLength: 3 }), fc.jsonValue());
// Biased toward strings and numbers on the field names the importers read, so documents
// get past the first "is this usable" check and reach the row-writing code.
const fieldValueArb = fc.oneof(
  { arbitrary: fc.string({ maxLength: 12 }), weight: 6 },
  { arbitrary: fc.integer(), weight: 2 },
  { arbitrary: valueArb, weight: 2 },
);
const documentArb: fc.Arbitrary<Record<string, unknown>> = fc
  .record(
    Object.fromEntries(FIELD_NAMES.map((field) => [field, fieldValueArb])) as Record<
      string,
      fc.Arbitrary<unknown>
    >,
    { requiredKeys: [] },
  )
  .chain((document) =>
    fc.dictionary(fc.string({ maxLength: 8 }), valueArb, { maxKeys: 2 }).map((extra) => ({
      ...extra,
      ...document,
    })),
  );
const envelopeArb = fc.record({ data: documentArb }).chain((envelope) =>
  fc.record({ timestampMs: fc.option(valueArb, { nil: undefined }) }).map((extra) => ({
    ...envelope,
    ...(extra.timestampMs === undefined ? {} : extra),
  })),
);
const collectionsArb = fc.array(
  fc.record({
    name: fc.oneof(
      { arbitrary: fc.constantFrom(...COLLECTION_NAMES), weight: 9 },
      { arbitrary: fc.string({ maxLength: 8 }), weight: 1 },
    ),
    data: fc.array(fc.oneof(documentArb, envelopeArb, valueArb), { maxLength: 4 }),
  }),
  { maxLength: 14 },
);

function totalRows(db: Database): number {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row.name));
  let total = 0;
  for (const table of tables) {
    total += Number(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get()?.n ?? 0);
  }
  return total;
}

describe('store import fuzz tests', () => {
  fcTest.prop([collectionsArb, fc.array(documentArb, { maxLength: 3 })])(
    'importIntoDatabase either imports and marks the database, or throws and leaves it exactly as it was',
    (collections, sessionDocuments) => {
      const db = createMigratedMemoryDatabase();
      try {
        const before = totalRows(db);
        const snapshot = parseLokiDatabase(JSON.stringify({ collections }), 'fuzz');
        let report: ReturnType<typeof importIntoDatabase> | undefined;
        try {
          report = importIntoDatabase({
            db,
            snapshot,
            sessionDocuments,
            importers: COLLECTION_IMPORTERS,
            source: 'fuzz',
          });
        } catch {
          // A rejected import must leave nothing behind: no marker, no rows.
          expect(readStoreMetadata(db, IMPORT_MARKER_KEY)).toBeUndefined();
          expect(totalRows(db)).toBe(before);
          return;
        }
        expect(report.imported).toBe(true);
        expect(readStoreMetadata(db, IMPORT_MARKER_KEY)).toBeDefined();
        for (const count of Object.values(report.rowsByTable)) {
          expect(Number.isInteger(count)).toBe(true);
          expect(count).toBeGreaterThanOrEqual(0);
        }
        // A second pass is a no-op: the marker stops a re-import.
        const after = totalRows(db);
        expect(
          importIntoDatabase({
            db,
            snapshot,
            sessionDocuments,
            importers: COLLECTION_IMPORTERS,
            source: 'fuzz',
          }),
        ).toEqual({ imported: false, rowsByTable: {} });
        expect(totalRows(db)).toBe(after);
      } finally {
        db.close();
      }
    },
  );

  fcTest.prop(
    [
      fc.oneof(
        fc.string(),
        fc.jsonValue().map((value) => JSON.stringify(value)),
        collectionsArb.map((collections) => JSON.stringify({ collections })),
      ),
    ],
    { numRuns: 50 },
  )(
    'runFirstStartImport either installs the database and backs up the legacy file, or fails typed and leaves the legacy file untouched with no database',
    (contents) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-import-fuzz-'));
      try {
        const legacyStorePath = path.join(directory, 'dd.json');
        const databasePath = path.join(directory, 'dd.sqlite');
        fs.writeFileSync(legacyStorePath, contents, 'utf8');
        try {
          const result = runFirstStartImport({
            storeDirectory: directory,
            legacyStorePath,
            databasePath,
            importers: COLLECTION_IMPORTERS,
          });
          expect(result.status).toBe('imported');
          expect(fs.existsSync(databasePath)).toBe(true);
          expect(fs.readFileSync(`${legacyStorePath}${LEGACY_STORE_BACKUP_SUFFIX}`, 'utf8')).toBe(
            contents,
          );
          expect(fs.existsSync(`${databasePath}.importing`)).toBe(false);
        } catch (error) {
          expect(error).toBeInstanceOf(StoreError);
          expect([IMPORT_FAILED_CODE, LEGACY_STORE_UNREADABLE_CODE]).toContain(
            (error as StoreError).code,
          );
          expect(fs.existsSync(databasePath)).toBe(false);
          expect(fs.existsSync(`${databasePath}.importing`)).toBe(false);
          expect(fs.readFileSync(legacyStorePath, 'utf8')).toBe(contents);
          expect(fs.existsSync(`${legacyStorePath}${LEGACY_STORE_BACKUP_SUFFIX}`)).toBe(false);
        }
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
