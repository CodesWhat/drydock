import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { StoreError } from './driver.js';
import {
  LEGACY_STORE_UNREADABLE_CODE,
  type LokiDocument,
  parseLokiDatabase,
  readLokiDatabase,
} from './loki-json.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const documentArb = fc.dictionary(
  fc.oneof(
    fc.constantFrom('$loki', 'meta', 'data', 'id', 'name', '__proto__', 'constructor'),
    fc.string(),
  ),
  fc.jsonValue(),
);
const collectionArb = fc.oneof(
  fc.record({
    name: fc.string(),
    data: fc.array(fc.oneof(documentArb, fc.jsonValue()), { maxLength: 4 }),
  }),
  fc.jsonValue(),
);
const databaseTextArb = fc.oneof(
  fc.string(),
  fc.json(),
  fc.jsonValue().map((value) => JSON.stringify(value)),
  fc
    .record({ collections: fc.array(collectionArb, { maxLength: 5 }) })
    .map((db) => JSON.stringify(db)),
);

function expectOnlyTypedStoreError(error: unknown): void {
  expect(error).toBeInstanceOf(StoreError);
  expect((error as StoreError).code).toBe(LEGACY_STORE_UNREADABLE_CODE);
}

describe('loki-json fuzz tests', () => {
  it('reads a minimal database', () => {
    const snapshot = parseLokiDatabase(
      JSON.stringify({ collections: [{ name: 'app', data: [{ $loki: 1, meta: {}, a: 1 }] }] }),
      'label',
    );
    expect(snapshot.documents('app')).toEqual([{ a: 1 }]);
  });

  fcTest.prop([databaseTextArb])(
    'parseLokiDatabase either reads the text or throws only the typed unreadable-store error',
    (text) => {
      try {
        const snapshot = parseLokiDatabase(text, 'fuzz');
        expect(snapshot.source).toBe('fuzz');
        for (const name of snapshot.collectionNames) {
          expect(snapshot.hasCollection(name)).toBe(true);
          expect(Array.isArray(snapshot.documents(name))).toBe(true);
          expect(Array.isArray(snapshot.records(name))).toBe(true);
        }
      } catch (error) {
        expectOnlyTypedStoreError(error);
      }
    },
  );

  fcTest.prop([fc.string()])(
    'text that is not JSON is always refused with the typed error',
    (text) => {
      fc.pre(!isJson(text));
      expect(() => parseLokiDatabase(text, 'fuzz')).toThrow(StoreError);
    },
  );

  fcTest.prop([fc.jsonValue()])(
    'JSON without a collections array is refused, not partially read',
    (value) => {
      fc.pre(
        typeof value !== 'object' ||
          value === null ||
          Array.isArray(value) ||
          !Array.isArray((value as Record<string, unknown>).collections),
      );
      try {
        parseLokiDatabase(JSON.stringify(value), 'fuzz');
        expect.unreachable('should have thrown');
      } catch (error) {
        expectOnlyTypedStoreError(error);
      }
    },
  );

  fcTest.prop([fc.array(collectionArb, { maxLength: 6 })])(
    'served documents are plain records without LokiJS injected fields, and unknown collections are empty',
    (collections) => {
      const snapshot = parseLokiDatabase(JSON.stringify({ collections }), 'fuzz');
      const named = collections.filter(
        (entry): entry is { name: string; data: unknown[] } =>
          typeof entry === 'object' &&
          entry !== null &&
          !Array.isArray(entry) &&
          typeof (entry as { name?: unknown }).name === 'string',
      );
      expect([...snapshot.collectionNames].sort()).toEqual(
        [...new Set(named.map((e) => e.name))].sort(),
      );
      for (const name of snapshot.collectionNames) {
        for (const list of [snapshot.documents(name), snapshot.records(name)]) {
          for (const document of list as LokiDocument[]) {
            expect(typeof document).toBe('object');
            expect(Array.isArray(document)).toBe(false);
            expect(Object.hasOwn(document, '$loki')).toBe(false);
            expect(Object.hasOwn(document, 'meta')).toBe(false);
          }
        }
      }
      expect(snapshot.documents('definitely-not-a-collection')).toEqual([]);
      expect(snapshot.records('definitely-not-a-collection')).toEqual([]);
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([fc.string({ maxLength: 40 })])(
    'readLokiDatabase on a missing file throws the typed error',
    (name) => {
      const missing = path.join(
        os.tmpdir(),
        'drydock-fuzz-missing-dir',
        `${name.replaceAll('\0', '')}.json`,
      );
      expect(fs.existsSync(missing)).toBe(false);
      try {
        readLokiDatabase(missing);
        expect.unreachable('should have thrown');
      } catch (error) {
        expectOnlyTypedStoreError(error);
      }
    },
  );
});

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
