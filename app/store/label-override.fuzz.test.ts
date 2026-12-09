import { fc, test as fcTest } from '@fast-check/vitest';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { LABEL_OWNED_FIELDS } from '../model/label-owned.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as labelOverride from './label-override.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

const KNOWN_FIELDS = LABEL_OWNED_FIELDS.map((spec) => spec.field) as string[];

let db: Database;
let counter = 0;

function freshScope(): labelOverride.LabelOverrideScope {
  counter += 1;
  return {
    key: `::local::fuzz-${counter}`,
    agent: '',
    watcher: 'local',
    kind: 'container',
    name: `fuzz-${counter}`,
  };
}

const changeArb = fc.record(
  {
    field: fc.oneof(fc.constantFrom(...KNOWN_FIELDS), fc.string()),
    op: fc.constantFrom('set', 'remove'),
    value: fc.oneof(fc.jsonValue(), fc.string(), fc.array(fc.string(), { maxLength: 4 })),
  },
  { requiredKeys: ['field', 'op'] },
) as fc.Arbitrary<labelOverride.LabelOverrideChange>;

describe('store/label-override fuzz tests', () => {
  beforeAll(() => {
    db = createMigratedMemoryDatabase();
    labelOverride.createCollections(db);
  });

  afterAll(() => {
    labelOverride.clearCollectionForTesting();
    db.close();
  });

  fcTest.prop([fc.array(changeArb, { maxLength: 6 })])(
    'a write either throws a LabelOverrideValidationError and stores nothing, or stores only readable registry fields',
    (changes) => {
      const scope = freshScope();
      let result: labelOverride.LabelOverrideWriteResult | undefined;
      try {
        result = labelOverride.writeLabelOverrideChanges(scope, changes, 'user:fuzz');
      } catch (error) {
        expect(error).toBeInstanceOf(labelOverride.LabelOverrideValidationError);
        expect(labelOverride.getLabelOverrideForScope(scope.key)).toBeUndefined();
        return;
      }
      expect(result.applied).toBe(true);
      const stored = labelOverride.getLabelOverrideForScope(scope.key);
      expect(stored?.invalid ?? []).toEqual([]);
      for (const field of Object.keys(stored?.fields ?? {})) {
        expect(KNOWN_FIELDS).toContain(field);
      }
      // What the cache holds is what the table holds.
      const row = db
        .prepare('SELECT fields FROM container_label_overrides WHERE scope_key = ?')
        .get(scope.key);
      if (stored === undefined) {
        expect(row).toBeUndefined();
      } else {
        expect(JSON.parse(String((row as { fields: unknown }).fields))).toEqual(stored.fields);
      }
    },
  );

  fcTest.prop([fc.string().filter((field) => !KNOWN_FIELDS.includes(field)), fc.jsonValue()])(
    'an unknown field is rejected for both set and remove',
    (field, value) => {
      const scope = freshScope();
      expect(() =>
        labelOverride.writeLabelOverrideChanges(scope, [{ field, op: 'set', value }], 'user:fuzz'),
      ).toThrow(labelOverride.LabelOverrideValidationError);
      expect(() =>
        labelOverride.writeLabelOverrideChanges(scope, [{ field, op: 'remove' }], 'user:fuzz'),
      ).toThrow(labelOverride.LabelOverrideValidationError);
      expect(labelOverride.getLabelOverrideForScope(scope.key)).toBeUndefined();
    },
  );
});
