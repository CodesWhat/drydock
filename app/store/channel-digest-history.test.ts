import path from 'node:path';
import { MS_PER_DAY } from '../model/maturity-policy.js';
import {
  createMigratedMemoryDatabase,
  createTemporaryStoreDirectory,
  removeTemporaryStoreDirectory,
} from '../test/sqlite-db.js';
import * as channelHistory from './channel-digest-history.js';
import { type Database, openDatabase } from './db/driver.js';
import { migrate } from './db/migrations.js';

const KEY = 'registry-1.docker.io/tautulli/tautulli:beta|linux/amd64';
const OTHER_KEY = 'registry-1.docker.io/library/transmission:latest|linux/amd64';
const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const DAY = MS_PER_DAY;

function observer(
  key = 'local::tautulli',
  anchorDigest?: string,
  needsEntries = 10,
  needsDays = 37,
) {
  return { key, anchorDigest, needsEntries, needsDays };
}

function digests(key = KEY): string[] {
  return (channelHistory.getChannelHistory(key)?.entries ?? []).map((entry) => entry.digest);
}

let db: Database;

beforeEach(() => {
  db = createMigratedMemoryDatabase();
  channelHistory.createCollections(db);
});

afterEach(() => {
  channelHistory.clearCollectionForTesting();
  db.close();
});

describe('store/channel-digest-history', () => {
  test('is a no-op until the store is wired to a database', () => {
    channelHistory.clearCollectionForTesting();

    expect(() =>
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0),
    ).not.toThrow();
    expect(channelHistory.getChannelHistory(KEY)).toBeUndefined();
  });

  test('has no history for a channel nobody observed', () => {
    expect(channelHistory.getChannelHistory(KEY)).toBeUndefined();
  });

  describe('ordering', () => {
    test('mints seq in first-observation order and tracks the head', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(KEY, { digest: 'd2' }, observer(), T0 + 1000);
      channelHistory.recordObservation(KEY, { digest: 'd3' }, observer(), T0 + 2000);

      const history = channelHistory.getChannelHistory(KEY);
      expect(history?.entries.map((entry) => [entry.digest, entry.seq])).toEqual([
        ['d1', 1],
        ['d2', 2],
        ['d3', 3],
      ]);
      expect(history).toMatchObject({ channelKey: KEY, headDigest: 'd3', headSeq: 3 });
    });

    test('re-observing the head mints nothing and leaves the row alone within a day', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0 + 60_000);

      const history = channelHistory.getChannelHistory(KEY);
      expect(history?.entries).toHaveLength(1);
      expect(history?.entries[0].lastSeenAt).toBe(new Date(T0).toISOString());
      expect(history?.lastScanAt).toBe(new Date(T0).toISOString());
    });

    test('touches the head, the entry and the observer once a day has passed', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0 + DAY + 1);

      const history = channelHistory.getChannelHistory(KEY);
      const touchedAt = new Date(T0 + DAY + 1).toISOString();
      expect(history?.entries[0].lastSeenAt).toBe(touchedAt);
      expect(history?.entries[0].firstSeenAt).toBe(new Date(T0).toISOString());
      expect(history?.lastScanAt).toBe(touchedAt);
      expect(db.prepare('SELECT last_seen_at FROM channel_observers').get()?.last_seen_at).toBe(
        touchedAt,
      );
    });

    test('a rollback moves the head back without a new entry or a reset first sighting', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(KEY, { digest: 'd2' }, observer(), T0 + 1000);
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0 + 2000);

      const history = channelHistory.getChannelHistory(KEY);
      expect(history?.entries).toHaveLength(2);
      expect(history).toMatchObject({ headDigest: 'd1', headSeq: 1 });
      expect(history?.entries[0].firstSeenAt).toBe(new Date(T0).toISOString());
      expect(history?.entries[0].lastSeenAt).toBe(new Date(T0 + 2000).toISOString());

      channelHistory.recordObservation(KEY, { digest: 'd3' }, observer(), T0 + 3000);
      expect(channelHistory.getChannelHistory(KEY)).toMatchObject({ headDigest: 'd3', headSeq: 3 });
    });

    test('fills in fields a first sighting lacked and never overwrites one already known', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(
        KEY,
        {
          digest: 'd1',
          indexDigest: 'idx1',
          created: '2026-10-31T00:00:00.000Z',
          publishedAt: '2026-10-31T01:00:00.000Z',
          publishedAtTrusted: true,
          softwareVersion: '2.1.0',
        },
        observer(),
        T0 + DAY + 1,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1', indexDigest: 'idx-other', softwareVersion: '9.9.9' },
        observer(),
        T0 + 2 * DAY + 2,
      );

      expect(channelHistory.getChannelHistory(KEY)?.entries[0]).toMatchObject({
        indexDigest: 'idx1',
        created: '2026-10-31T00:00:00.000Z',
        publishedAt: '2026-10-31T01:00:00.000Z',
        publishedAtTrusted: true,
        softwareVersion: '2.1.0',
      });
    });

    test('stores a trusted publish date from the first sighting', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1', publishedAt: '2026-10-31T00:00:00.000Z', publishedAtTrusted: true },
        observer(),
        T0,
      );

      expect(channelHistory.getChannelHistory(KEY)?.entries[0]).toMatchObject({
        publishedAt: '2026-10-31T00:00:00.000Z',
        publishedAtTrusted: true,
      });
    });

    test('keeps each channel to its own sequence', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(OTHER_KEY, { digest: 'x1' }, observer('local::tr'), T0);
      channelHistory.recordObservation(KEY, { digest: 'd2' }, observer(), T0 + 1000);

      expect(digests(KEY)).toEqual(['d1', 'd2']);
      expect(channelHistory.getChannelHistory(OTHER_KEY)).toMatchObject({ headSeq: 1 });
    });
  });

  describe('observers', () => {
    test('two containers on one channel share one history', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::b', 'd1'), T0 + 1);
      channelHistory.recordObservation(KEY, { digest: 'd2' }, observer('local::a', 'd1'), T0 + 2);
      channelHistory.recordObservation(KEY, { digest: 'd2' }, observer('local::b', 'd1'), T0 + 3);

      expect(digests()).toEqual(['d1', 'd2']);
      expect(db.prepare('SELECT COUNT(*) AS n FROM channel_observers').get()?.n).toBe(2);
    });

    test('rewrites an observer whose anchor changed and leaves an unchanged one alone', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', undefined), T0);
      expect(
        db.prepare('SELECT anchor_digest FROM channel_observers').get()?.anchor_digest,
      ).toBeNull();

      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', 'd1'),
        T0 + 1000,
      );
      expect(db.prepare('SELECT anchor_digest FROM channel_observers').get()?.anchor_digest).toBe(
        'd1',
      );
      expect(db.prepare('SELECT last_seen_at FROM channel_observers').get()?.last_seen_at).toBe(
        new Date(T0 + 1000).toISOString(),
      );

      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', 'd1'),
        T0 + 2000,
      );
      expect(db.prepare('SELECT last_seen_at FROM channel_observers').get()?.last_seen_at).toBe(
        new Date(T0 + 1000).toISOString(),
      );
    });

    test('rewrites an observer when only the number of entries it needs changed', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1', 10), T0);
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', 'd1', 12),
        T0 + 1,
      );

      expect(db.prepare('SELECT needs_entries FROM channel_observers').get()).toEqual({
        needs_entries: 12,
      });
    });

    test('rewrites an observer whose retention needs changed', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', 'd1', 10, 37),
        T0,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', 'd1', 12, 37),
        T0 + 1,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', 'd1', 12, 50),
        T0 + 2,
      );

      expect(db.prepare('SELECT needs_entries, needs_days FROM channel_observers').get()).toEqual({
        needs_entries: 12,
        needs_days: 50,
      });
    });
  });

  describe('pruning', () => {
    function observeMany(count: number, anchorDigest: string | undefined, needsEntries = 0) {
      for (let index = 1; index <= count; index += 1) {
        channelHistory.recordObservation(
          KEY,
          { digest: `d${index}` },
          observer('local::a', anchorDigest, needsEntries, 0),
          T0 + index * 1000,
        );
      }
    }

    test('keeps the newest 16 entries when nothing needs more', () => {
      observeMany(20, undefined);

      expect(digests()).toEqual(Array.from({ length: 16 }, (_, index) => `d${index + 5}`));
    });

    test('keeps what a policy asks for up to the 64-entry ceiling', () => {
      observeMany(80, undefined, 30);
      expect(digests()).toHaveLength(30);

      db.exec(
        'DELETE FROM channel_digest_history; DELETE FROM channel_head; DELETE FROM channel_observers;',
      );
      observeMany(80, undefined, 500);
      expect(digests()).toHaveLength(64);
    });

    test('never drops the anchor a live container runs, however old', () => {
      observeMany(30, 'd1');

      const kept = digests();
      expect(kept[0]).toBe('d1');
      expect(kept).toHaveLength(17);
      expect(kept).toContain('d30');
    });

    test('never drops the head, even when it is an old digest after a rollback', () => {
      observeMany(30, undefined);
      channelHistory.recordObservation(
        KEY,
        { digest: 'd20' },
        observer('local::a', undefined, 0, 0),
        T0 + 40_000,
      );

      expect(channelHistory.getChannelHistory(KEY)?.headDigest).toBe('d20');
      expect(digests()).toContain('d20');
    });

    test('keeps a head past the entry cap when a smaller policy takes over', () => {
      observeMany(30, undefined, 30);
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', undefined, 0, 0),
        T0 + 40_000,
      );

      expect(digests()).toEqual([
        'd1',
        ...Array.from({ length: 16 }, (_, index) => `d${index + 15}`),
      ]);
    });

    test('drops entries first seen before the age cap unless they are protected', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'old' },
        observer('local::a', 'anchor', 0, 0),
        T0,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'anchor' },
        observer('local::a', 'anchor', 0, 0),
        T0 + 1000,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'mid' },
        observer('local::a', 'anchor', 0, 0),
        T0 + 2000,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'head' },
        observer('local::a', 'anchor', 0, 0),
        T0 + 91 * DAY,
      );

      expect(digests()).toEqual(['anchor', 'head']);
    });

    test('a policy that needs a longer window keeps older entries', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'old' },
        observer('local::a', undefined, 0, 395),
        T0,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'head' },
        observer('local::a', undefined, 0, 395),
        T0 + 100 * DAY,
      );

      expect(digests()).toEqual(['old', 'head']);
    });

    test('tolerates a stored first-sighting stamp that does not parse', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::a', undefined, 0, 0),
        T0,
      );
      db.prepare("UPDATE channel_digest_history SET first_seen_at = 'garbage'").run();
      channelHistory.recordObservation(
        KEY,
        { digest: 'd2' },
        observer('local::a', undefined, 0, 0),
        T0 + 1000,
      );

      expect(digests()).toEqual(['d1', 'd2']);
    });
  });

  describe('orphans', () => {
    test('drops a channel nobody has observed for two weeks, on the next write anywhere', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', 'x1'),
        T0 + 15 * DAY,
      );

      expect(channelHistory.getChannelHistory(KEY)).toBeUndefined();
      expect(db.prepare('SELECT COUNT(*) AS n FROM channel_digest_history').get()?.n).toBe(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM channel_observers').get()?.n).toBe(1);
      expect(channelHistory.getChannelHistory(OTHER_KEY)).toBeDefined();
    });

    test('keeps a channel while any container still observes it', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::b', 'd1'),
        T0 + 13 * DAY,
      );
      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::c', 'x1'),
        T0 + 15 * DAY,
      );

      expect(channelHistory.getChannelHistory(KEY)).toBeDefined();
      expect(
        db.prepare('SELECT observer_key FROM channel_observers WHERE channel_key = ?').all(KEY),
      ).toEqual([{ observer_key: 'local::b' }]);
    });

    test('keeps a recently scanned channel even with no observer row left', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      db.prepare('DELETE FROM channel_observers').run();
      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', 'x1'),
        T0 + 5 * DAY,
      );

      expect(channelHistory.getChannelHistory(KEY)).toBeDefined();
    });
  });

  test('survives closing and reopening the database', () => {
    const directory = createTemporaryStoreDirectory();
    try {
      const location = path.join(directory, 'dd.sqlite');
      const first = openDatabase(location);
      migrate(first);
      channelHistory.createCollections(first);
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      channelHistory.recordObservation(
        KEY,
        { digest: 'd2' },
        observer('local::a', 'd1'),
        T0 + 1000,
      );
      first.close();

      const second = openDatabase(location);
      migrate(second);
      channelHistory.createCollections(second);
      const history = channelHistory.getChannelHistory(KEY);
      expect(history?.entries.map((entry) => entry.digest)).toEqual(['d1', 'd2']);
      expect(history).toMatchObject({ headDigest: 'd2', headSeq: 2 });

      channelHistory.recordObservation(
        KEY,
        { digest: 'd3' },
        observer('local::a', 'd1'),
        T0 + 2000,
      );
      expect(channelHistory.getChannelHistory(KEY)).toMatchObject({ headSeq: 3 });
      second.close();
    } finally {
      removeTemporaryStoreDirectory(directory);
    }
  });
});
