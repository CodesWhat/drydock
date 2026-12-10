import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import { writeStoreMetadata } from './db/import.js';
import * as silenceStore from './notification-silence.js';

const METADATA_KEY = 'notification-silences';
const NOW = Date.parse('2026-03-01T12:00:00Z');
const inMinutes = (minutes: number) => new Date(NOW + minutes * 60_000);
const iso = (minutes: number) => inMinutes(minutes).toISOString();

let db: Database;

function storedSilences(): unknown {
  const row = db.prepare('SELECT value FROM store_metadata WHERE key = ?').get(METADATA_KEY);
  return row === undefined ? undefined : JSON.parse(String(row.value));
}

function storedUpdatedAt(): unknown {
  return db.prepare('SELECT updated_at FROM store_metadata WHERE key = ?').get(METADATA_KEY)
    ?.updated_at;
}

function reload(documents: unknown) {
  writeStoreMetadata(db, METADATA_KEY, JSON.stringify(documents));
  silenceStore.createCollections(db);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  silenceStore.resetSilencesForTests();
  db = createMigratedMemoryDatabase();
  silenceStore.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  silenceStore.resetSilencesForTests();
});

describe('notification silence store mutation guards', () => {
  const valid = {
    id: 'keep-me',
    ruleId: 'rule-a',
    createdAt: iso(-5),
    expiresAt: iso(30),
  };

  test('keeps a stored silence that carries a rule id, with every field intact', () => {
    reload([valid]);

    expect(silenceStore.getActiveSilences(NOW)).toStrictEqual([valid]);
  });

  test('keeps a stored global silence that has no rule id', () => {
    const { ruleId: _ruleId, ...global } = valid;
    reload([global]);

    expect(silenceStore.getActiveSilences(NOW)).toStrictEqual([global]);
  });

  test.each([
    ['null', null],
    ['a string', 'silence'],
    ['a number', 7],
    ['an array', []],
    ['a missing id', { ...valid, id: undefined }],
    ['a numeric id', { ...valid, id: 4 }],
    ['a missing createdAt', { ...valid, createdAt: undefined }],
    ['a numeric createdAt', { ...valid, createdAt: 4 }],
    ['a missing expiresAt', { ...valid, expiresAt: undefined }],
    ['a numeric expiresAt', { ...valid, expiresAt: Date.parse(iso(30)) }],
    ['an unparseable expiresAt', { ...valid, expiresAt: 'not a date' }],
    ['a numeric ruleId', { ...valid, ruleId: 9 }],
    ['a null ruleId', { ...valid, ruleId: null }],
  ])('drops a stored entry with %s and keeps the valid one beside it', (_label, bad) => {
    reload([bad, valid]);

    expect(silenceStore.getActiveSilences(NOW)).toStrictEqual([valid]);
  });

  test.each([
    ['not an array', { silences: [valid] }],
    ['not JSON', '{oops'],
  ])('starts empty when the stored document is %s', (_label, document) => {
    if (typeof document === 'string') {
      writeStoreMetadata(db, METADATA_KEY, document);
    } else {
      reload(document);
    }
    silenceStore.createCollections(db);

    expect(silenceStore.getActiveSilences(NOW)).toStrictEqual([]);
  });

  test('createCollections drops silences from a previous database when the new one has none', () => {
    silenceStore.addSilence({ expiresAt: inMinutes(10) }, NOW);
    const fresh = createMigratedMemoryDatabase();
    try {
      silenceStore.createCollections(fresh);

      expect(silenceStore.getActiveSilences(NOW)).toStrictEqual([]);
    } finally {
      fresh.close();
    }
  });

  test('only writes to the database when pruning actually removed something', () => {
    silenceStore.addSilence({ expiresAt: inMinutes(60) }, NOW);
    const writtenAt = storedUpdatedAt();

    vi.setSystemTime(NOW + 10 * 60_000);
    silenceStore.getActiveSilences(NOW + 1000);
    silenceStore.findMatchingSilence('any-rule', { respectGlobal: true }, NOW + 1000);

    expect(storedUpdatedAt()).toBe(writtenAt);
    expect(storedSilences()).toHaveLength(1);
  });

  test('persists the pruned list once a silence expires', () => {
    silenceStore.addSilence({ ruleId: 'short', expiresAt: inMinutes(5) }, NOW);
    const longLived = silenceStore.addSilence({ ruleId: 'long', expiresAt: inMinutes(60) }, NOW);

    vi.setSystemTime(NOW + 10 * 60_000);
    silenceStore.getActiveSilences(NOW + 10 * 60_000);

    expect(storedSilences()).toStrictEqual([longLived]);
  });

  test('a silence added without optional fields has no optional keys at all', () => {
    const added = silenceStore.addSilence({ expiresAt: inMinutes(10) }, NOW);

    expect(Object.keys(added).sort()).toStrictEqual(['createdAt', 'expiresAt', 'id']);
    expect(Object.keys(silenceStore.getActiveSilences(NOW)[0]).sort()).toStrictEqual([
      'createdAt',
      'expiresAt',
      'id',
    ]);
    expect(Object.keys((storedSilences() as object[])[0]).sort()).toStrictEqual([
      'createdAt',
      'expiresAt',
      'id',
    ]);
  });

  test.each([
    ['ruleId', { ruleId: 'r' }],
    ['reason', { reason: 'maintenance' }],
    ['createdBy', { createdBy: 'scott' }],
  ])('a silence added with only %s carries just that optional key', (key, optional) => {
    const added = silenceStore.addSilence({ expiresAt: inMinutes(10), ...optional }, NOW);

    expect(Object.keys(added).sort()).toStrictEqual([key, 'createdAt', 'expiresAt', 'id'].sort());
    expect(added[key as 'ruleId' | 'reason' | 'createdBy']).toBe(Object.values(optional)[0]);
  });

  test('keeps empty-string optional fields instead of treating them as absent', () => {
    const added = silenceStore.addSilence(
      { ruleId: '', reason: '', createdBy: '', expiresAt: inMinutes(10) },
      NOW,
    );

    expect(added).toMatchObject({ ruleId: '', reason: '', createdBy: '' });
  });

  test('resetSilencesForTests clears the list and detaches the database', () => {
    silenceStore.addSilence({ expiresAt: inMinutes(10) }, NOW);
    expect(silenceStore.getActiveSilences(NOW)).toHaveLength(1);
    const writtenAt = storedUpdatedAt();

    silenceStore.resetSilencesForTests();
    expect(silenceStore.getActiveSilences(NOW)).toStrictEqual([]);

    vi.setSystemTime(NOW + 60_000);
    silenceStore.addSilence({ expiresAt: inMinutes(10) }, NOW);
    expect(storedUpdatedAt()).toBe(writtenAt);
  });
});
