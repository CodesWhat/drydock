import type { Container } from '../../model/container.js';
import { isContainerSortMode, normalizeContainerSortMode, sortContainers } from './sorting.js';

function make(fields: Record<string, unknown>): Container {
  return fields as unknown as Container;
}

function names(containers: Container[]): unknown[] {
  return containers.map((container) => container.name);
}

describe('sortContainers (mutation guards)', () => {
  describe('direction', () => {
    const input = [make({ name: 'b' }), make({ name: 'c' }), make({ name: 'a' })];

    test('ascending name keeps alphabetical order', () => {
      expect(names(sortContainers(input, 'name'))).toEqual(['a', 'b', 'c']);
    });

    test('descending name reverses alphabetical order', () => {
      expect(names(sortContainers(input, '-name'))).toEqual(['c', 'b', 'a']);
    });

    test('ascending status keeps update-available containers first', () => {
      const containers = [
        make({ name: 'a', updateAvailable: false }),
        make({ name: 'b', updateAvailable: true }),
      ];
      expect(names(sortContainers(containers, 'status'))).toEqual(['b', 'a']);
      expect(names(sortContainers(containers, '-status'))).toEqual(['a', 'b']);
    });

    test('does not mutate the input array', () => {
      const copy = [...input];
      sortContainers(input, '-name');
      expect(input).toEqual(copy);
    });
  });

  describe('name sort', () => {
    test('treats a non-string name as an empty string', () => {
      const containers = [make({ name: 'a' }), make({ name: undefined }), make({ name: 42 })];
      expect(names(sortContainers(containers, 'name'))).toEqual([undefined, 42, 'a']);
    });
  });

  describe('status sort', () => {
    test('breaks ties by name', () => {
      const containers = [
        make({ name: 'z', updateAvailable: true }),
        make({ name: 'a', updateAvailable: true }),
      ];
      expect(names(sortContainers(containers, 'status'))).toEqual(['a', 'z']);
    });

    test('breaks ties by name whichever order the containers arrive in', () => {
      const first = make({ name: 'a', updateAvailable: true });
      const second = make({ name: 'z', updateAvailable: true });
      expect(sortContainers([first, second], 'status')).toEqual([first, second]);
      expect(sortContainers([second, first], 'status')).toEqual([first, second]);
      const quiet = [
        make({ name: 'q', updateAvailable: false }),
        make({ name: 'b', updateAvailable: false }),
      ];
      expect(names(sortContainers(quiet, 'status'))).toEqual(['b', 'q']);
      expect(names(sortContainers([...quiet].reverse(), 'status'))).toEqual(['b', 'q']);
    });

    test('uses an empty string for a non-string name when breaking ties', () => {
      const containers = [
        make({ name: 'a', updateAvailable: false }),
        make({ name: undefined, updateAvailable: false }),
      ];
      expect(names(sortContainers(containers, 'status'))).toEqual([undefined, 'a']);
    });

    test('puts update-available first whichever side it is on', () => {
      const withUpdate = make({ name: 'z', updateAvailable: true });
      const without = make({ name: 'a', updateAvailable: false });
      expect(sortContainers([withUpdate, without], 'status')).toEqual([withUpdate, without]);
      expect(sortContainers([without, withUpdate], 'status')).toEqual([withUpdate, without]);
    });
  });

  describe('age sort', () => {
    const young = make({ name: 'young', updateAvailable: true, updateAge: 1000 });
    const old = make({ name: 'old', updateAvailable: true, updateAge: 9000 });
    const none = make({ name: 'none', updateAvailable: false });

    test('puts the oldest pending update first', () => {
      expect(names(sortContainers([young, old], 'age'))).toEqual(['old', 'young']);
      expect(names(sortContainers([old, young], 'age'))).toEqual(['old', 'young']);
    });

    test('puts containers with an age ahead of containers without one, in either input order', () => {
      expect(names(sortContainers([none, young], 'age'))).toEqual(['young', 'none']);
      expect(names(sortContainers([young, none], 'age'))).toEqual(['young', 'none']);
    });

    test('breaks equal ages by name', () => {
      const first = make({ name: 'a', updateAvailable: true, updateAge: 500 });
      const second = make({ name: 'b', updateAvailable: true, updateAge: 500 });
      expect(names(sortContainers([second, first], 'age'))).toEqual(['a', 'b']);
      expect(names(sortContainers([first, second], 'age'))).toEqual(['a', 'b']);
    });

    test('breaks ties between containers without an age by name', () => {
      const first = make({ name: 'a', updateAvailable: false });
      const second = make({ name: 'b', updateAvailable: false });
      expect(names(sortContainers([second, first], 'age'))).toEqual(['a', 'b']);
      expect(names(sortContainers([first, second], 'age'))).toEqual(['a', 'b']);
    });

    test('descending age puts the youngest first and ageless containers last-to-first', () => {
      expect(names(sortContainers([old, young, none], '-age'))).toEqual(['none', 'young', 'old']);
    });

    test('tie-break key uses an empty string for a missing watcher', () => {
      const noWatcher = make({ name: 'n', id: 'i', updateAvailable: false });
      const withWatcher = make({ watcher: 'a', name: 'n', id: 'i', updateAvailable: false });
      expect(sortContainers([withWatcher, noWatcher], 'age')).toEqual([noWatcher, withWatcher]);
    });

    test('tie-break key uses an empty string for a missing name', () => {
      const noName = make({ watcher: 'w', id: 'z', updateAvailable: false });
      const named = make({ watcher: 'w', name: 'a', id: 'z', updateAvailable: false });
      expect(sortContainers([named, noName], 'age')).toEqual([noName, named]);
    });

    test('tie-break key uses an empty string for a missing id', () => {
      const noId = make({ watcher: 'w', name: 'n', updateAvailable: false });
      const withId = make({ watcher: 'w', name: 'n', id: 'a', updateAvailable: false });
      expect(sortContainers([withId, noId], 'age')).toEqual([noId, withId]);
    });

    test('tie-break key orders by watcher, then name, then id', () => {
      const a = make({ watcher: 'a', name: 'z', id: 'z', updateAvailable: false });
      const b = make({ watcher: 'b', name: 'a', id: 'a', updateAvailable: false });
      const c = make({ watcher: 'b', name: 'b', id: 'a', updateAvailable: false });
      const d = make({ watcher: 'b', name: 'b', id: 'b', updateAvailable: false });
      expect(sortContainers([d, c, b, a], 'age')).toEqual([a, b, c, d]);
    });
  });

  describe('age sort over a larger mixed set', () => {
    test('orders by age descending, then ageless containers by name', () => {
      const containers = Array.from({ length: 90 }, (_, index) =>
        index % 3 === 0
          ? make({ name: `n${String(index).padStart(3, '0')}`, updateAvailable: false })
          : make({
              name: `n${String(index).padStart(3, '0')}`,
              updateAvailable: true,
              updateAge: ((index * 37) % 11) * 1000,
            }),
      );
      const expected = [...containers].sort((left, right) => {
        const leftAge = left.updateAvailable
          ? (left as { updateAge: number }).updateAge
          : undefined;
        const rightAge = right.updateAvailable
          ? (right as { updateAge: number }).updateAge
          : undefined;
        if (leftAge !== undefined && rightAge !== undefined && leftAge !== rightAge) {
          return rightAge - leftAge;
        }
        if (leftAge !== undefined && rightAge === undefined) return -1;
        if (leftAge === undefined && rightAge !== undefined) return 1;
        return left.name < right.name ? -1 : 1;
      });
      expect(names(sortContainers(containers, 'age'))).toEqual(names(expected));
      expect(names(sortContainers([...containers].reverse(), 'age'))).toEqual(names(expected));
    });
  });

  describe('mode routing', () => {
    test('name mode ignores image creation dates', () => {
      const alpha = make({ name: 'a', image: { created: '2024-01-01T00:00:00.000Z' } });
      const beta = make({ name: 'b', image: { created: '2020-01-01T00:00:00.000Z' } });
      expect(sortContainers([beta, alpha], 'name')).toEqual([alpha, beta]);
      expect(sortContainers([alpha, beta], 'created')).toEqual([beta, alpha]);
    });
  });

  describe('created sort', () => {
    test('puts the oldest image first', () => {
      const older = make({ name: 'z', image: { created: '2020-01-01T00:00:00.000Z' } });
      const newer = make({ name: 'a', image: { created: '2024-01-01T00:00:00.000Z' } });
      expect(names(sortContainers([newer, older], 'created'))).toEqual(['z', 'a']);
      expect(names(sortContainers([newer, older], '-created'))).toEqual(['a', 'z']);
    });

    test('breaks equal creation dates by name', () => {
      const created = '2022-05-05T00:00:00.000Z';
      const first = make({ name: 'a', image: { created } });
      const second = make({ name: 'b', image: { created } });
      expect(names(sortContainers([second, first], 'created'))).toEqual(['a', 'b']);
      expect(names(sortContainers([first, second], 'created'))).toEqual(['a', 'b']);
    });

    test('puts containers with a valid date ahead of those without, in either input order', () => {
      const valid = make({ name: 'z', image: { created: '2022-05-05T00:00:00.000Z' } });
      const invalid = make({ name: 'a', image: { created: 'garbage' } });
      expect(names(sortContainers([invalid, valid], 'created'))).toEqual(['z', 'a']);
      expect(names(sortContainers([valid, invalid], 'created'))).toEqual(['z', 'a']);
    });

    test('breaks ties between invalid dates by name', () => {
      const first = make({ name: 'a', image: { created: 'garbage' } });
      const second = make({ name: 'b', image: { created: 'nope' } });
      expect(names(sortContainers([second, first], 'created'))).toEqual(['a', 'b']);
      expect(names(sortContainers([first, second], 'created'))).toEqual(['a', 'b']);
    });

    test('treats a container without an image as having no date', () => {
      const noImage = make({ name: 'a' });
      const noCreated = make({ name: 'b', image: {} });
      const valid = make({ name: 'z', image: { created: '2022-05-05T00:00:00.000Z' } });
      expect(names(sortContainers([noImage, noCreated, valid], 'created'))).toEqual([
        'z',
        'a',
        'b',
      ]);
    });
  });
});

describe('isContainerSortMode', () => {
  test.each(['name', '-name', 'status', '-status', 'age', '-age', 'created', '-created'])(
    'accepts %s',
    (mode) => {
      expect(isContainerSortMode(mode)).toBe(true);
    },
  );

  test.each(['', 'Name', 'size', '--name', ' name'])('rejects %j', (mode) => {
    expect(isContainerSortMode(mode)).toBe(false);
  });
});

describe('normalizeContainerSortMode', () => {
  test.each([
    ['name', 'name'],
    ['-name', 'name'],
    ['status', 'status'],
    ['-status', 'status'],
    ['age', 'age'],
    ['-age', 'age'],
    ['created', 'created'],
    ['-created', 'created'],
  ] as const)('maps %s to %s', (input, expected) => {
    expect(normalizeContainerSortMode(input)).toBe(expected);
  });
});
