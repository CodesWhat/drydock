import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import type { Database } from '../driver.js';
import { parseLokiDatabase } from '../loki-json.js';
import { updateLifecycleCacheImporter } from './update-lifecycle-cache.js';

function snapshotOf(
  cacheDocuments: Record<string, unknown>[],
  containerRecords: Record<string, unknown>[],
) {
  return parseLokiDatabase(
    JSON.stringify({
      collections: [
        { name: 'update-lifecycle-cache', data: cacheDocuments },
        { name: 'containers', data: containerRecords.map((data) => ({ data })) },
      ],
    }),
    'dd.json',
  );
}

function cacheDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cacheKey: 'local::myapp',
    updateDetectedAt: '2026-01-01T00:00:00.000Z',
    resultSignature: '{"tag":"v2"}',
    expiresAt: 1_000,
    ...overrides,
  };
}

describe('update-lifecycle-cache importer mutant coverage', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
  });

  afterEach(() => {
    db.close();
  });

  function run(cacheDocuments: Record<string, unknown>[], containers: Record<string, unknown>[]) {
    const recordSkipped = vi.fn();
    const rows = updateLifecycleCacheImporter.importInto({
      db,
      snapshot: snapshotOf(cacheDocuments, containers),
      sessionDocuments: [],
      recordSkipped,
    });
    return { rows, recordSkipped };
  }

  function cacheKeys(): string[] {
    return (
      db.prepare('SELECT cache_key FROM update_lifecycle_cache ORDER BY cache_key').all() as {
        cache_key: string;
      }[]
    ).map((row) => row.cache_key);
  }

  test('a container with an empty-string agent counts as local', () => {
    const { rows } = run(
      [cacheDocument()],
      [{ id: 'c1', watcher: 'local', name: 'myapp', agent: '' }],
    );
    expect(rows).toBe(1);
    expect(cacheKeys()).toStrictEqual(['::local::myapp']);
  });

  test('a container with a non-string agent counts as local', () => {
    const { rows } = run(
      [cacheDocument()],
      [{ id: 'c1', watcher: 'local', name: 'myapp', agent: 7 }],
    );
    expect(rows).toBe(1);
  });

  test('a container with a named agent is not matched, and does not make a local one ambiguous', () => {
    const { rows } = run(
      [cacheDocument()],
      [
        { id: 'remote', watcher: 'local', name: 'myapp', agent: 'edge-1' },
        { id: 'local', watcher: 'local', name: 'myapp' },
      ],
    );
    expect(rows).toBe(1);
    expect(cacheKeys()).toStrictEqual(['::local::myapp']);
  });

  test('a container without a watcher does not collide with a container whose watcher is "undefined"', () => {
    const { rows } = run(
      [cacheDocument({ cacheKey: 'undefined::myapp' })],
      [
        { id: 'no-watcher', name: 'myapp' },
        { id: 'odd-watcher', watcher: 'undefined', name: 'myapp' },
      ],
    );
    expect(rows).toBe(1);
    expect(cacheKeys()).toStrictEqual(['::undefined::myapp']);
  });

  test('a container without a name does not collide with a container named "undefined"', () => {
    const { rows } = run(
      [cacheDocument({ cacheKey: 'local::undefined' })],
      [
        { id: 'no-name', watcher: 'local' },
        { id: 'odd-name', watcher: 'local', name: 'undefined' },
      ],
    );
    expect(rows).toBe(1);
    expect(cacheKeys()).toStrictEqual(['::local::undefined']);
  });

  test('a container with a non-string watcher does not collide with one whose watcher is the same text', () => {
    const { rows } = run(
      [cacheDocument({ cacheKey: '5::myapp' })],
      [
        { id: 'num-watcher', watcher: 5, name: 'myapp' },
        { id: 'str-watcher', watcher: '5', name: 'myapp' },
      ],
    );
    expect(rows).toBe(1);
    expect(cacheKeys()).toStrictEqual(['::5::myapp']);
  });

  test('records a skip for a malformed cache document and still imports the rest', () => {
    const { rows, recordSkipped } = run(
      [{ cacheKey: 'local::myapp' }, cacheDocument()],
      [{ id: 'c1', watcher: 'local', name: 'myapp' }],
    );
    expect(rows).toBe(1);
    expect(recordSkipped).toHaveBeenCalledTimes(1);
    expect(recordSkipped).toHaveBeenCalledWith('update_lifecycle_cache');
  });

  test('a non-string firstSeenAt or maturityGatePendingSince is stored as NULL', () => {
    run(
      [cacheDocument({ firstSeenAt: 5, maturityGatePendingSince: {} })],
      [{ id: 'c1', watcher: 'local', name: 'myapp' }],
    );
    expect(
      db
        .prepare('SELECT first_seen_at, maturity_gate_pending_since FROM update_lifecycle_cache')
        .get(),
    ).toEqual({ first_seen_at: null, maturity_gate_pending_since: null });
  });
});
