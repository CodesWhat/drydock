import Joi from 'joi';
import { describe, expect, test } from 'vitest';
import joiCron from './joi-cron.js';

const joi = joiCron(Joi);
const schema = joi.object({ cron: joi.string().cron().default('0 */6 * * *') });

describe('joiCron', () => {
  test.each([
    '0 */6 * * *',
    '* * * * *',
    '*/5 * * * * *',
    '0 9-17 * * 1-5',
    '0 0 * * MON-FRI',
    '0 0 1,15 * *',
    '@daily',
    '@hourly',
    '@annually',
    '0 0 * * 5L',
  ])('accepts %s', (expression) => {
    const { error, value } = schema.validate({ cron: expression });
    expect(error).toBeUndefined();
    expect(value.cron).toBe(expression);
  });

  // cron-parser v5 rejects lists whose items overlap. joi-cron-expression's
  // v2 and node-cron (which schedules the value) both accept them.
  test.each([
    '*/15,30 * * * *',
    '0 9,9 * * *',
    '0 0 * * 1-5,3',
    '0 0 1-15,10 * *',
    '1,* * * * *',
    '0 2-4,3 * * *',
    '0 1,1 0 * * *',
  ])('accepts overlapping list items in %s', (expression) => {
    const { error, value } = schema.validate({ cron: expression });
    expect(error).toBeUndefined();
    expect(value.cron).toBe(expression);
  });

  test.each([
    '1,1 60 * * *',
    '*/15,30 99 * * *',
    '0 9,9 * * * * *',
    '60,60 * * * *',
    '1,abc * * * *',
    '0 0 * * 1-5,3 extra extra',
  ])('still rejects an invalid expression with overlapping items: %s', (expression) => {
    const { error } = schema.validate({ cron: expression });
    expect(error?.message).toContain('must be a cron expression');
  });

  test.each([
    'abc',
    '60 * * * *',
    '0 0 32 * *',
    '0 24 * * *',
    '0 0 * 13 *',
    '* * * * * * *',
    '   ',
  ])('rejects %s', (expression) => {
    const { error } = schema.validate({ cron: expression });
    expect(error?.message).toContain('must be a cron expression');
  });

  test('applies the default when the value is omitted', () => {
    expect(schema.validate({}).value).toEqual({ cron: '0 */6 * * *' });
  });

  test('still behaves as a Joi string for non-string input', () => {
    const { error } = schema.validate({ cron: 5 });
    expect(error?.message).toContain('must be a string');
  });

  test('names the rejected value in the message', () => {
    const { error } = schema.validate({ cron: 'nope' });
    expect(error?.message).toBe('"nope" must be a cron expression');
  });
});
