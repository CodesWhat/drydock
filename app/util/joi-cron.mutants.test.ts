import Joi from 'joi';
import { describe, expect, test } from 'vitest';
import joiCron from './joi-cron.js';

// Built per call so the extension runs inside the test, where mutants in it are exercised.
function makeSchema() {
  const joi = joiCron(Joi);
  return joi.object({ cron: joi.string().cron() });
}

function check(expression: string) {
  return makeSchema().validate({ cron: expression });
}

describe('joiCron rejection message', () => {
  test('names the offending value and carries the string.cron code', () => {
    const { error } = check('not a cron');
    expect(error?.message).toBe('"not a cron" must be a cron expression');
    expect(error?.details[0].type).toBe('string.cron');
    expect(error?.details[0].context?.value).toBe('not a cron');
  });

  test('a rejected value that carries an overlap error names itself too', () => {
    expect(check('1,1 60 * * *').error?.message).toBe('"1,1 60 * * *" must be a cron expression');
  });
});

describe('joiCron overlapping list items', () => {
  test.each([
    '9,9 * * * *',
    '* 9,9 * * *',
    '* * 5,5 * *',
    '* * * 3,3 *',
    '* * * * 1,1',
    '9,9 * * * * *',
    '* 9,9 * * * *',
    '1,* * * * *',
    '*,1 * * * *',
    '1,2,2 * * * *',
    '9,9 9,9 9,9 * * *',
  ])('accepts %s, whichever field overlaps', (expression) => {
    expect(check(expression).error).toBeUndefined();
  });

  test.each([
    '1,1 60 * * *',
    '60 1,1 * * *',
    '1,1 * 32 * *',
    '1,1 * * 13 *',
    '1,1 * * * 8',
    '1,1 * * * * 8',
    '1,1 * * * foo',
    '1,1 25,25 * * *',
    '9,9 * * * 9,9',
    '1,60 * * * *',
    '1,1,60 * * * *',
    '60,1,1 * * * *',
    'x,1,1 * * * *',
    '1,1,x * * * *',
  ])('rejects %s, an invalid item anywhere after an overlap', (expression) => {
    expect(check(expression).error?.message).toBe(`"${expression}" must be a cron expression`);
  });

  test.each(['  9,9 * * * *', '9,9 * * * *  ', ' \t9,9  *  * * *\n'])(
    'accepts %j, surrounding whitespace is not a field',
    (expression) => {
      expect(check(expression).error).toBeUndefined();
    },
  );

  test('every item of every field is checked, not just one', () => {
    // First field fine, last field invalid.
    expect(check('9,9 * * * 1,x').error).toBeDefined();
    // First list item invalid, later one fine.
    expect(check('x,9,9 * * * *').error).toBeDefined();
    // Only the second list item of the second field invalid.
    expect(check('9,9 5,x * * *').error).toBeDefined();
  });

  test('an invalid value without an overlap is rejected on its own', () => {
    for (const expression of ['60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', 'a b c d e']) {
      expect(check(expression).error).toBeDefined();
    }
  });
});

describe('joiCron list items that are only invalid on their own', () => {
  // The parser reports just the overlap for these, so each item has to be probed alone.
  test.each([
    '* * * * L,L',
    '* * * * * L,L',
    '* * * * 1,L,L',
    '* * * * L,L,1',
    '* * * * L,1,L',
    '* * * * 1,1,L,L',
  ])('rejects %s', (expression) => {
    expect(check(expression).error?.message).toBe(`"${expression}" must be a cron expression`);
  });

  test('the same overlap with valid items is accepted', () => {
    expect(check('* * * * 5,5').error).toBeUndefined();
    expect(check('* * * * 1,1,5,5').error).toBeUndefined();
  });
});

describe('joiCron whitespace handling', () => {
  test('field separators of any width or kind still allow overlapping items', () => {
    for (const expression of [
      '9,9  *  *  *  *',
      '9,9\t*\t*\t*\t*',
      '  9,9 * * * *',
      '9,9 * * * *  ',
      '0   9,9 * * *',
    ]) {
      expect(check(expression).error).toBeUndefined();
    }
  });

  test('wide separators do not hide an invalid field', () => {
    for (const expression of [
      '9,9  60  *  *  *',
      '9,9\t60\t*\t*\t*',
      '  9,9 60 * * *',
      '9,9 * * * 8  ',
      '0   9,9 99 * *',
    ]) {
      expect(check(expression).error).toBeDefined();
    }
  });

  test('a field count the parser rejects is rejected even with an overlap', () => {
    expect(check('9,9 * * * * * * *').error).toBeDefined();
  });
});

describe('joiCron plain acceptance', () => {
  test('accepts a valid expression untouched and rejects the blank string', () => {
    expect(check('*/5 * * * *').value).toEqual({ cron: '*/5 * * * *' });
    expect(check('').error).toBeDefined();
  });

  test('is a string rule: non-strings are rejected before the cron check', () => {
    expect(makeSchema().validate({ cron: 5 }).error?.details[0].type).toBe('string.base');
  });
});
