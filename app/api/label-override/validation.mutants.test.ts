/**
 * Mutation-killing tests for `validation.ts`: the exact size limits, the refused characters
 * and which repeated-field errors are reported.
 */
import { parsePatchBody, validateOverrideValue } from './validation.js';

const set = (field: string, value: unknown) => ({ field, op: 'set', value });
const parse = (...changes: unknown[]) => parsePatchBody({ revision: 0, changes });
const names = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`);

describe('values', () => {
  test('an icon with a second line after its slug is refused', () => {
    expect(validateOverrideValue('displayIcon', 'sh:abc\nxyz')).toEqual({ code: 'invalid-icon' });
  });

  test.each(['a<b', 'a>b'])('a display name holding %j is refused', (value) => {
    expect(validateOverrideValue('displayName', value)).toEqual({
      code: 'display-name-invalid-characters',
    });
  });

  test('refused dependency names are echoed as written', () => {
    expect(validateOverrideValue('dependsOn', ['db', 'bad name', 5, null, {}])).toEqual({
      code: 'invalid-name',
      entries: ['bad name', '5', 'null', '[object Object]'],
    });
  });

  test.each(['dependsOn', 'actionTriggerInclude'])('%s holds 32 entries and no more', (field) => {
    expect(validateOverrideValue(field, names(32))).toEqual({ value: names(32) });
    expect(validateOverrideValue(field, names(33))).toEqual({ code: 'too-many-entries' });
  });
});

describe('changes', () => {
  test('all nine fields can be changed at once', () => {
    const fields = [
      'displayName',
      'displayIcon',
      'dependsOn',
      'dependsOnAction',
      'notificationTriggerInclude',
      'notificationTriggerExclude',
      'actionTriggerInclude',
      'actionTriggerExclude',
      'actionTriggerAuto',
    ];

    const parsed = parse(...fields.map((field) => ({ field, op: 'remove' })));

    expect(parsed).toMatchObject({ ok: true });
    expect(parsed.ok && parsed.changes).toHaveLength(9);
  });

  test('removing an unknown field is refused as unknown', () => {
    expect(parse({ field: 'nope', op: 'remove' })).toEqual({
      ok: false,
      errors: [{ field: 'nope', code: 'unknown-field' }],
    });
  });

  test('each repeated field is reported', () => {
    expect(
      parse(
        set('displayName', 'a'),
        set('displayName', 'b'),
        set('displayIcon', 'sh:a'),
        set('displayIcon', 'sh:b'),
      ),
    ).toEqual({
      ok: false,
      errors: [
        { field: 'displayName', code: 'duplicate-field' },
        { field: 'displayIcon', code: 'duplicate-field' },
      ],
    });
  });

  test('a repeat is still reported when the first change to the field was invalid', () => {
    expect(parse(set('displayName', ''), set('displayName', 'b'))).toEqual({
      ok: false,
      errors: [
        { field: 'displayName', code: 'display-name-empty' },
        { field: 'displayName', code: 'duplicate-field' },
      ],
    });
  });
});
