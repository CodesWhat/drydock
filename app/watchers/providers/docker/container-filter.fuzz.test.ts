import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  buildContainerWatchFilter,
  shouldWatchContainer,
  validateContainerFilterPattern,
  validateLabelFilterPattern,
} from './container-filter.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

const containerName = fc.stringMatching(/^[a-z0-9][a-z0-9_.-]{0,15}$/);
const labelKey = fc.stringMatching(/^[a-z][a-z0-9.-]{0,15}$/);
const labelValue = fc.string({ maxLength: 20 });

describe('container watch filter fuzz tests', () => {
  it('includes only containers matching the include pattern', () => {
    const filter = buildContainerWatchFilter({ containers: { include: '^web' } });
    expect(shouldWatchContainer(undefined, false, filter, ['/web-1'], {})).toBe(true);
    expect(shouldWatchContainer(undefined, false, filter, ['/db'], {})).toBe(false);
  });

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'the Joi pattern validators return the input or throw a plain Error',
    (pattern) => {
      for (const validate of [validateContainerFilterPattern, validateLabelFilterPattern]) {
        try {
          expect(validate(pattern)).toBe(pattern);
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).name).toBe('Error');
        }
      }
    },
  );

  fcTest.prop([
    fc.string({ unit: 'binary', maxLength: 100 }),
    fc.string({ unit: 'binary', maxLength: 100 }),
  ])(
    'buildContainerWatchFilter throws only a labelled Error and shouldWatchContainer never throws',
    (containersPattern, labelsPattern) => {
      try {
        const filter = buildContainerWatchFilter({
          containers: { include: containersPattern },
          labels: { exclude: labelsPattern },
        });
        for (const watchLabel of [undefined, '', 'true', 'false', 'TRUE']) {
          expect(
            typeof shouldWatchContainer(watchLabel, true, filter, ['/a', 'b'], { x: 'y' }),
          ).toBe('boolean');
        }
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/^Invalid (regular expression|label filter)/);
      }
    },
  );

  fcTest.prop([
    fc.option(fc.array(fc.string({ maxLength: 20 }), { maxLength: 4 }), { nil: undefined }),
    fc.option(fc.dictionary(fc.string({ maxLength: 12 }), labelValue, { maxKeys: 4 }), {
      nil: undefined,
    }),
    fc.boolean(),
  ])('shouldWatchContainer tolerates any names and labels', (names, labels, watchByDefault) => {
    const filter = buildContainerWatchFilter({
      containers: { include: '.' },
      labels: { exclude: 'skip=yes' },
    });
    expect(typeof shouldWatchContainer(undefined, watchByDefault, filter, names, labels)).toBe(
      'boolean',
    );
    expect(typeof shouldWatchContainer(undefined, watchByDefault, undefined, names, labels)).toBe(
      'boolean',
    );
  });

  fcTest.prop([containerName, fc.array(containerName, { maxLength: 4 }), fc.boolean()])(
    'an escaped container name include matches exactly the containers carrying that name',
    (name, others, watchByDefault) => {
      const filter = buildContainerWatchFilter({
        containers: { include: `^${escapeRegex(name)}$` },
      });
      expect(shouldWatchContainer(undefined, watchByDefault, filter, [`/${name}`], {})).toBe(true);
      for (const other of others.filter((candidate) => candidate !== name)) {
        expect(shouldWatchContainer(undefined, watchByDefault, filter, [`/${other}`], {})).toBe(
          false,
        );
      }
    },
  );

  fcTest.prop([containerName, fc.boolean()])(
    'an exclude match beats an include match, and an explicit dd.watch label beats both',
    (name, watchByDefault) => {
      const filter = buildContainerWatchFilter({
        containers: { include: '.', exclude: `^${escapeRegex(name)}$` },
      });
      expect(shouldWatchContainer(undefined, watchByDefault, filter, [name], {})).toBe(false);
      expect(shouldWatchContainer('true', watchByDefault, filter, [name], {})).toBe(true);
      expect(shouldWatchContainer('false', watchByDefault, undefined, [name], {})).toBe(false);
    },
  );

  fcTest.prop([labelKey, labelValue, fc.boolean()])(
    'a label filter matches the key alone or key=value, against own labels only',
    (key, value, includeValue) => {
      const filter = buildContainerWatchFilter({
        labels: { include: includeValue ? `${key}=^${escapeRegex(value)}$` : key },
      });
      expect(shouldWatchContainer(undefined, false, filter, [], { [key]: value })).toBe(true);
      expect(shouldWatchContainer(undefined, false, filter, [], {})).toBe(false);
    },
  );

  fcTest.prop([
    fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'),
  ])('a label filter never matches keys inherited from Object.prototype', (key) => {
    const filter = buildContainerWatchFilter({ labels: { include: key } });
    expect(shouldWatchContainer(undefined, false, filter, [], {})).toBe(false);
    const parsedLabels = JSON.parse('{"__proto__": {"polluted": "yes"}}');
    expect(shouldWatchContainer(undefined, false, filter, [], parsedLabels)).toBe(
      key === '__proto__',
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
  });
});
