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
