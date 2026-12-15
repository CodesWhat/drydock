/**
 * Mutation-testing pins for the log ring buffer: capacity, wrap-around ordering, inclusive
 * `since` filtering and the component listing. The module keeps its state at file scope, so
 * every test loads a fresh copy.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

type BufferModule = typeof import('./buffer.js');

let buffer: BufferModule;

function entry(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: 1,
    level: 'info',
    component: 'drydock',
    msg: 'message',
    ...overrides,
  };
}

beforeEach(async () => {
  vi.resetModules();
  buffer = await import('./buffer.js');
});

describe('capacity and wrap-around', () => {
  test('holds exactly 1000 entries once it has wrapped', () => {
    for (let i = 0; i < 1001; i++) {
      buffer.addEntry(entry({ msg: `m-${i}` }));
    }

    const all = buffer.getEntries({ tail: 5000 });

    expect(all).toHaveLength(1000);
    expect(all[0].msg).toBe('m-1');
    expect(all[999].msg).toBe('m-1000');
  });

  test('returns the survivors oldest first after wrapping part way round', () => {
    for (let i = 0; i < 1005; i++) {
      buffer.addEntry(entry({ msg: `m-${i}` }));
    }

    const all = buffer.getEntries({ tail: 5000 });

    expect(all).toHaveLength(1000);
    expect(all.map((e) => e.msg)).toStrictEqual(
      Array.from({ length: 1000 }, (_, i) => `m-${i + 5}`),
    );
  });

  test('returns a partially filled buffer in insertion order', () => {
    for (let i = 0; i < 3; i++) {
      buffer.addEntry(entry({ msg: `m-${i}` }));
    }

    expect(buffer.getEntries().map((e) => e.msg)).toStrictEqual(['m-0', 'm-1', 'm-2']);
  });

  test('lists each component once after the buffer is full and has wrapped', () => {
    for (let i = 0; i < 1003; i++) {
      buffer.addEntry(entry({ component: i % 2 === 0 ? 'even' : 'odd' }));
    }

    expect(buffer.getComponents()).toStrictEqual(['even', 'odd']);
  });
});

describe('since filter', () => {
  test('includes an entry stamped exactly at the since boundary', () => {
    buffer.addEntry(entry({ timestamp: 99, msg: 'before' }));
    buffer.addEntry(entry({ timestamp: 100, msg: 'at' }));
    buffer.addEntry(entry({ timestamp: 101, msg: 'after' }));

    const results = buffer.getEntries({ since: 100 });

    expect(results.map((e) => e.msg)).toStrictEqual(['at', 'after']);
  });

  test('treats a since of 0 as a real boundary rather than no filter', () => {
    buffer.addEntry(entry({ timestamp: -5, msg: 'negative' }));
    buffer.addEntry(entry({ timestamp: 0, msg: 'zero' }));

    expect(buffer.getEntries({ since: 0 }).map((e) => e.msg)).toStrictEqual(['zero']);
  });
});

describe('tail', () => {
  test('returns every entry when tail equals the number of matches', () => {
    for (let i = 0; i < 4; i++) {
      buffer.addEntry(entry({ msg: `m-${i}` }));
    }

    expect(buffer.getEntries({ tail: 4 })).toHaveLength(4);
    expect(buffer.getEntries({ tail: 3 }).map((e) => e.msg)).toStrictEqual(['m-1', 'm-2', 'm-3']);
    expect(buffer.getEntries({ tail: 10 })).toHaveLength(4);
  });
});

describe('level names that collide with Object.prototype members', () => {
  const colliding = ['constructor', 'toString', 'hasOwnProperty', '__proto__'];

  test.each(colliding)('a requested level of %s is unknown and filters nothing', (level) => {
    expect(buffer.getMinLevel(level)).toBe(0);

    buffer.addEntry(entry({ level: 'debug', msg: 'debug' }));
    buffer.addEntry(entry({ level: 'info', msg: 'info' }));
    expect(buffer.getEntries({ level }).map((e) => e.msg)).toStrictEqual(['debug', 'info']);
  });

  test.each(colliding)(
    'an entry logged at level %s passes when no level filter is set',
    (level) => {
      expect(buffer.meetsMinLevel(entry({ level }), 0)).toBe(true);
      expect(buffer.meetsMinLevel(entry({ level }), buffer.getMinLevel('info'))).toBe(false);
    },
  );
});

describe('component listing', () => {
  test('is empty before any entry is added', () => {
    expect(buffer.getComponents()).toStrictEqual([]);
    expect(buffer.getEntries()).toStrictEqual([]);
  });

  test('returns each distinct component once, sorted, skipping empty names', () => {
    buffer.addEntry(entry({ component: 'watcher' }));
    buffer.addEntry(entry({ component: 'api' }));
    buffer.addEntry(entry({ component: '' }));
    buffer.addEntry(entry({ component: 'api' }));

    expect(buffer.getComponents()).toStrictEqual(['api', 'watcher']);
  });
});
