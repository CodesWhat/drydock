import os from 'node:os';
import path from 'node:path';
import {
  LEGACY_SESSIONS_COLLECTION,
  LEGACY_STORE_UNREADABLE_CODE,
  parseLokiDatabase,
  readLokiDatabase,
} from './loki-json.js';

function capture(action: () => unknown): Error & { code?: string } {
  try {
    action();
  } catch (error: unknown) {
    return error as Error & { code?: string };
  }
  throw new Error('expected the action to throw');
}

describe('loki-json mutants', () => {
  test('the legacy session collection is named Sessions', () => {
    expect(LEGACY_SESSIONS_COLLECTION).toBe('Sessions');
  });

  test('the unreadable error code is the stable public string', () => {
    expect(LEGACY_STORE_UNREADABLE_CODE).toBe('STORE_LEGACY_STORE_UNREADABLE');
    expect(capture(() => parseLokiDatabase('{', 'dd.json')).code).toBe(
      'STORE_LEGACY_STORE_UNREADABLE',
    );
  });

  test('invalid JSON keeps the parser error as the cause', () => {
    const error = capture(() => parseLokiDatabase('{', 'dd.json'));
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(error.message).toContain('Cannot read the legacy store at dd.json');
  });

  test('an unreadable file keeps the filesystem error as the cause', () => {
    const missing = path.join(os.tmpdir(), 'drydock-loki-json-mutants-absent', 'dd.json');
    const error = capture(() => readLokiDatabase(missing));
    expect((error.cause as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(error.code).toBe('STORE_LEGACY_STORE_UNREADABLE');
  });

  test('documents drop $loki and meta individually and keep every other field', () => {
    const snapshot = parseLokiDatabase(
      JSON.stringify({
        collections: [
          {
            name: 'things',
            data: [
              { $loki: 1, id: 'a', loki: 'kept', metadata: 'kept' },
              { meta: { revision: 0 }, id: 'b', $lokiish: 'kept' },
            ],
          },
        ],
      }),
      'dd.json',
    );
    expect(snapshot.documents('things')).toEqual([
      { id: 'a', loki: 'kept', metadata: 'kept' },
      { id: 'b', $lokiish: 'kept' },
    ]);
  });

  test('records drop $loki and meta from the inner record of an envelope', () => {
    const snapshot = parseLokiDatabase(
      JSON.stringify({
        collections: [
          {
            name: 'wrapped',
            data: [
              { $loki: 1, meta: {}, data: { $loki: 7, meta: { created: 1 }, id: 'a', keep: true } },
            ],
          },
        ],
      }),
      'dd.json',
    );
    expect(snapshot.records('wrapped')).toEqual([{ id: 'a', keep: true }]);
  });

  test('a collection without a data array exists and is empty', () => {
    const snapshot = parseLokiDatabase(
      JSON.stringify({ collections: [{ name: 'bare' }, { name: 'text', data: 'nope' }] }),
      'dd.json',
    );
    expect(snapshot.hasCollection('bare')).toBe(true);
    expect(snapshot.documents('bare')).toEqual([]);
    expect(snapshot.documents('text')).toEqual([]);
    expect(snapshot.records('bare')).toEqual([]);
    expect(snapshot.collectionNames).toEqual(['bare', 'text']);
  });

  test('an unknown collection reads as empty without being reported as present', () => {
    const snapshot = parseLokiDatabase(JSON.stringify({ collections: [] }), 'dd.json');
    expect(snapshot.hasCollection('missing')).toBe(false);
    expect(snapshot.documents('missing')).toEqual([]);
    expect(snapshot.records('missing')).toEqual([]);
  });
});
