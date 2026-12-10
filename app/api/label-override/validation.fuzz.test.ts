import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { LABEL_OWNED_FIELDS, parseLabelOverrideFields } from '../../model/label-owned.js';
import { normalizeRoutingEntry, parsePatchBody, validateOverrideValue } from './validation.js';

const KNOWN_FIELDS = LABEL_OWNED_FIELDS.map((spec) => spec.field) as string[];

const fieldArb = fc.oneof(fc.constantFrom(...KNOWN_FIELDS), fc.string());
// Request bodies arrive from JSON.parse, so no null-prototype objects or bigints.
const anyValueArb = fc.anything();
const jsonValueArb = fc.jsonValue();

// Values biased toward what each field kind accepts, so the "accepted" branch is exercised.
const nameListArb = fc.array(
  fc.oneof(fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,20}$/), fc.string()),
  {
    maxLength: 40,
  },
);
const routingListArb = fc.array(
  fc.oneof(
    fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,10}(\.[A-Za-z0-9]{1,5}){0,2}(:[a-zA-Z]{0,8})?$/),
    fc.string(),
  ),
  { maxLength: 40 },
);
const iconArb = fc.oneof(
  fc
    .tuple(fc.constantFrom('sh', 'hl', 'si', 'SH', 'mdi'), fc.constantFrom(':', '-'), fc.string())
    .map(([prefix, separator, slug]) => `${prefix}${separator}${slug}`),
  fc.string(),
);
const targetedValueArb = fc.oneof(
  anyValueArb,
  nameListArb,
  routingListArb,
  iconArb,
  fc.string(),
  fc.constantFrom('update', 'restart', ' update', 'RESTART'),
);

describe('label override validation fuzz tests', () => {
  it('rejects an unknown field with unknown-field', () => {
    expect(validateOverrideValue('nope', 'x')).toEqual({ code: 'unknown-field' });
  });

  fcTest.prop([fieldArb, targetedValueArb])(
    'validateOverrideValue never throws and returns a value or a code',
    (field, value) => {
      const result = validateOverrideValue(field, value);
      if ('code' in result) {
        expect(typeof result.code).toBe('string');
        expect(result.code.length).toBeGreaterThan(0);
      } else {
        expect(KNOWN_FIELDS).toContain(field);
        expect(typeof result.value === 'string' || Array.isArray(result.value)).toBe(true);
      }
    },
  );

  fcTest.prop([fc.string().filter((field) => !KNOWN_FIELDS.includes(field)), targetedValueArb])(
    'an unknown field name is always rejected, whatever the value',
    (field, value) => {
      expect(validateOverrideValue(field, value)).toEqual({ code: 'unknown-field' });
    },
  );

  fcTest.prop([fc.constantFrom(...KNOWN_FIELDS), targetedValueArb])(
    'an accepted value is stable under re-validation and readable by the store reader',
    (field, value) => {
      const result = validateOverrideValue(field, value);
      fc.pre(!('code' in result));
      const accepted = (result as { value: string | string[] }).value;
      expect(validateOverrideValue(field, accepted)).toEqual({ value: accepted });
      const stored = parseLabelOverrideFields({
        [field]: { value: accepted, updatedAt: '', updatedBy: '' },
      });
      expect(stored.invalid).toEqual([]);
      expect(stored.fields).toHaveProperty(field);
    },
  );

  fcTest.prop([fc.string()])(
    'display names that are accepted are trimmed, bounded and free of markup',
    (name) => {
      const result = validateOverrideValue('displayName', name);
      fc.pre(!('code' in result));
      const accepted = (result as { value: string }).value;
      expect(accepted).toBe(accepted.trim());
      expect([...accepted].length).toBeGreaterThan(0);
      expect([...accepted].length).toBeLessThanOrEqual(128);
      expect(accepted).not.toMatch(/[<>]/);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting control characters are rejected
      expect(accepted).not.toMatch(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/);
    },
  );

  fcTest.prop([routingListArb])(
    'accepted routing lists are bounded, unique and well formed',
    (list) => {
      const result = validateOverrideValue('actionTriggerInclude', list);
      fc.pre(!('code' in result));
      const accepted = (result as { value: string[] }).value;
      expect(accepted.length).toBeLessThanOrEqual(32);
      const keys = accepted.map(normalizeRoutingEntry);
      expect(new Set(keys).size).toBe(keys.length);
      for (const entry of accepted) {
        expect(entry).toMatch(
          /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9][A-Za-z0-9_-]*){0,2}(:[A-Za-z]+)?$/,
        );
      }
    },
  );

  fcTest.prop([nameListArb])(
    'accepted dependsOn lists hold only valid, unique container names',
    (list) => {
      const result = validateOverrideValue('dependsOn', list);
      fc.pre(!('code' in result));
      const accepted = (result as { value: string[] }).value;
      expect(accepted.length).toBeLessThanOrEqual(32);
      expect(new Set(accepted).size).toBe(accepted.length);
      for (const name of accepted) {
        expect(name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/);
      }
    },
  );

  fcTest.prop([anyValueArb])('parsePatchBody never throws on arbitrary input', (body) => {
    const result = parsePatchBody(body);
    expect(typeof result.ok).toBe('boolean');
  });

  fcTest.prop([
    fc.record(
      {
        revision: fc.oneof(fc.integer({ min: -2, max: 5 }), jsonValueArb),
        overrideId: fc.oneof(fc.string(), jsonValueArb),
        changes: fc.oneof(
          jsonValueArb,
          fc.array(
            fc.record(
              {
                field: fieldArb,
                op: fc.oneof(fc.constantFrom('set', 'remove'), fc.string()),
                value: jsonValueArb,
              },
              { requiredKeys: [] },
            ),
            { maxLength: 12 },
          ),
        ),
      },
      { requiredKeys: [] },
    ),
  ])(
    'a parsed patch body only ever holds registry fields, once each, within the change cap',
    (body) => {
      const result = parsePatchBody(body);
      if (result.ok) {
        expect(Number.isInteger(result.revision)).toBe(true);
        expect(result.revision).toBeGreaterThanOrEqual(0);
        if (result.revision > 0) {
          expect(result.overrideId).toBeTruthy();
        }
        expect(result.changes.length).toBeGreaterThan(0);
        expect(result.changes.length).toBeLessThanOrEqual(9);
        const fields = result.changes.map((change) => change.field);
        expect(new Set(fields).size).toBe(fields.length);
        for (const change of result.changes) {
          expect(KNOWN_FIELDS).toContain(change.field);
          if (change.op === 'set') {
            expect(validateOverrideValue(change.field, change.value)).toEqual({
              value: change.value,
            });
          } else {
            expect(change).not.toHaveProperty('value');
          }
        }
      } else {
        expect(result.errors.length).toBeGreaterThan(0);
      }
    },
  );

  it('does not let a __proto__ field name through', () => {
    const body = JSON.parse(
      '{"revision":0,"changes":[{"field":"__proto__","op":"set","value":"x"}]}',
    );
    expect(parsePatchBody(body)).toEqual({
      ok: false,
      errors: [{ field: '__proto__', code: 'unknown-field' }],
    });
  });
});
