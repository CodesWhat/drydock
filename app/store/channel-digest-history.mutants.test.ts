import { MS_PER_DAY } from '../model/maturity-policy.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as channelHistory from './channel-digest-history.js';
import type { Database } from './db/driver.js';

const KEY = 'registry-1.docker.io/tautulli/tautulli:beta|linux/amd64';
const OTHER_KEY = 'registry-1.docker.io/library/transmission:latest|linux/amd64';
const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const DAY = MS_PER_DAY;
const iso = (ms: number) => new Date(ms).toISOString();

function observer(key = 'local::a', anchorDigest?: string, needsEntries = 0, needsDays = 0) {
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

function lastSeen() {
  return {
    entry: db.prepare('SELECT last_seen_at AS at FROM channel_digest_history').get()?.at,
    head: db.prepare('SELECT last_scan_at AS at FROM channel_head').get()?.at,
    observer: db.prepare('SELECT last_seen_at AS at FROM channel_observers').get()?.at,
  };
}

describe('store/channel-digest-history mutants', () => {
  describe('trusted publish dates', () => {
    test('an untrusted first sighting is stored and read back as untrusted', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1', publishedAt: '2026-10-01T00:00:00Z' },
        observer(),
        T0,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'd2', publishedAt: '2026-10-02T00:00:00Z', publishedAtTrusted: false },
        observer(),
        T0 + 1000,
      );

      expect(
        db
          .prepare(
            'SELECT digest, published_at_trusted AS t FROM channel_digest_history ORDER BY seq',
          )
          .all(),
      ).toEqual([
        { digest: 'd1', t: 0 },
        { digest: 'd2', t: 0 },
      ]);
      expect(
        channelHistory.getChannelHistory(KEY)?.entries.map((entry) => entry.publishedAtTrusted),
      ).toStrictEqual([false, false]);
    });

    test('a trusted first sighting is stored and read back as trusted', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1', publishedAt: '2026-10-01T00:00:00Z', publishedAtTrusted: true },
        observer(),
        T0,
      );
      expect(channelHistory.getChannelHistory(KEY)?.entries[0].publishedAtTrusted).toBe(true);
    });

    test('a later trusted sighting upgrades an untrusted entry, an untrusted one never downgrades', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(KEY, { digest: 'd2' }, observer(), T0 + 1000);
      const trustOf = () =>
        channelHistory.getChannelHistory(KEY)?.entries.map((entry) => entry.publishedAtTrusted);
      expect(trustOf()).toStrictEqual([false, false]);

      // Head moves back onto d1, which refreshes it.
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1', publishedAt: '2026-10-01T00:00:00Z', publishedAtTrusted: true },
        observer(),
        T0 + 2000,
      );
      expect(trustOf()).toStrictEqual([true, false]);

      // A later untrusted sighting of the same digest leaves it trusted.
      channelHistory.recordObservation(KEY, { digest: 'd2' }, observer(), T0 + 3000);
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1', publishedAtTrusted: false },
        observer(),
        T0 + 4000,
      );
      expect(trustOf()).toStrictEqual([true, false]);
    });

    test('a refresh with no trust flag does not mark an untrusted entry trusted', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0);
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), T0 + DAY);
      expect(channelHistory.getChannelHistory(KEY)?.entries[0].publishedAtTrusted).toBe(false);
    });
  });

  describe('the one-day touch gate', () => {
    function recordThree(at: number) {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer(), at);
    }

    test('nothing is rewritten one millisecond short of a day', () => {
      recordThree(T0);
      recordThree(T0 + DAY - 1);
      expect(lastSeen()).toStrictEqual({ entry: iso(T0), head: iso(T0), observer: iso(T0) });
    });

    test('the entry, the head and the observer are all rewritten at exactly one day', () => {
      recordThree(T0);
      recordThree(T0 + DAY);
      expect(lastSeen()).toStrictEqual({
        entry: iso(T0 + DAY),
        head: iso(T0 + DAY),
        observer: iso(T0 + DAY),
      });
    });

    test.each([
      ['entry', 'UPDATE channel_digest_history SET last_seen_at'],
      ['head', 'UPDATE channel_head SET last_scan_at'],
      ['observer', 'UPDATE channel_observers SET last_seen_at'],
    ])('an unparseable stored %s stamp is rewritten at once', (which, statement) => {
      recordThree(T0);
      db.prepare(`${statement} = 'garbage'`).run();
      recordThree(T0 + 1000);
      expect(lastSeen()[which as 'entry' | 'head' | 'observer']).toBe(iso(T0 + 1000));
    });
  });

  describe('pruning limits', () => {
    test('the cap follows the largest need among observers', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'd0' },
        observer('local::big', undefined, 25, 0),
        T0,
      );
      for (let index = 1; index <= 40; index += 1) {
        channelHistory.recordObservation(
          KEY,
          { digest: `d${index}` },
          observer('local::small', undefined, 0, 0),
          T0 + index * 1000,
        );
      }
      expect(digests()).toHaveLength(25);
      expect(digests().at(-1)).toBe('d40');
    });

    test('an entry cap of 16 keeps exactly 16 and a need of 17 keeps 17', () => {
      for (let index = 1; index <= 17; index += 1) {
        channelHistory.recordObservation(
          KEY,
          { digest: `d${index}` },
          observer('local::a', undefined, 0, 0),
          T0 + index * 1000,
        );
      }
      expect(digests()).toHaveLength(16);
      expect(digests()[0]).toBe('d2');

      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', undefined, 17, 0),
        T0,
      );
      for (let index = 2; index <= 20; index += 1) {
        channelHistory.recordObservation(
          OTHER_KEY,
          { digest: `x${index}` },
          observer('local::b', undefined, 17, 0),
          T0 + index * 1000,
        );
      }
      expect(digests(OTHER_KEY)).toHaveLength(17);
      expect(digests(OTHER_KEY)[0]).toBe('x4');
    });

    test('an anchor held by another observer is protected from pruning', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'd1' },
        observer('local::pinned', 'd1', 0, 0),
        T0,
      );
      for (let index = 2; index <= 30; index += 1) {
        channelHistory.recordObservation(
          KEY,
          { digest: `d${index}` },
          observer('local::runner', undefined, 0, 0),
          T0 + index * 1000,
        );
      }
      expect(digests()).toContain('d1');
      expect(digests()).toHaveLength(17);
    });

    test('an observer without an anchor protects nothing but the head', () => {
      for (let index = 1; index <= 20; index += 1) {
        channelHistory.recordObservation(
          KEY,
          { digest: `d${index}` },
          observer('local::a', undefined, 0, 0),
          T0 + index * 1000,
        );
      }
      expect(digests()).not.toContain('undefined');
      expect(digests()).not.toContain('null');
      expect(digests()).toHaveLength(16);
    });
  });

  describe('retention window', () => {
    function recordPair(oldAt: number, headAt: number, needsDays = 0) {
      channelHistory.recordObservation(
        KEY,
        { digest: 'old' },
        observer('local::a', undefined, 0, needsDays),
        oldAt,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'head' },
        observer('local::a', undefined, 0, needsDays),
        headAt,
      );
    }

    test('an entry first seen exactly 90 days ago is kept', () => {
      recordPair(T0, T0 + 90 * DAY);
      expect(digests()).toStrictEqual(['old', 'head']);
    });

    test('an entry first seen more than 90 days ago is dropped', () => {
      recordPair(T0, T0 + 90 * DAY + 1);
      expect(digests()).toStrictEqual(['head']);
    });

    test('the longest need among observers sets the window', () => {
      channelHistory.recordObservation(
        KEY,
        { digest: 'old' },
        observer('local::short', undefined, 0, 0),
        T0,
      );
      channelHistory.recordObservation(
        KEY,
        { digest: 'head' },
        observer('local::long', undefined, 0, 200),
        T0 + 150 * DAY,
      );
      expect(digests()).toStrictEqual(['old', 'head']);
    });

    test('a need shorter than 90 days does not shorten the window', () => {
      recordPair(T0, T0 + 80 * DAY, 10);
      expect(digests()).toStrictEqual(['old', 'head']);
    });
  });

  describe('orphan collection', () => {
    test('an observer idle for 13 days is still counted, so its channel survives', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', 'x1'),
        T0 + 13 * DAY,
      );
      expect(
        db.prepare('SELECT observer_key FROM channel_observers WHERE channel_key = ?').all(KEY),
      ).toEqual([{ observer_key: 'local::a' }]);
      expect(channelHistory.getChannelHistory(KEY)).toBeDefined();
    });

    test('an observer idle for exactly 14 days is kept, one millisecond more is dropped', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', 'x1'),
        T0 + 14 * DAY,
      );
      expect(channelHistory.getChannelHistory(KEY)).toBeDefined();

      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', 'x1'),
        T0 + 14 * DAY + 1,
      );
      expect(channelHistory.getChannelHistory(KEY)).toBeUndefined();
    });

    test('an observerless channel scanned exactly 14 days ago is kept, a millisecond more is dropped', () => {
      channelHistory.recordObservation(KEY, { digest: 'd1' }, observer('local::a', 'd1'), T0);
      db.prepare('DELETE FROM channel_observers').run();

      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', 'x1'),
        T0 + 14 * DAY,
      );
      expect(channelHistory.getChannelHistory(KEY)).toBeDefined();

      channelHistory.recordObservation(
        OTHER_KEY,
        { digest: 'x1' },
        observer('local::b', 'x1'),
        T0 + 14 * DAY + 1,
      );
      expect(channelHistory.getChannelHistory(KEY)).toBeUndefined();
      expect(
        db
          .prepare('SELECT COUNT(*) AS n FROM channel_digest_history WHERE channel_key = ?')
          .get(KEY)?.n,
      ).toBe(0);
    });
  });
});
