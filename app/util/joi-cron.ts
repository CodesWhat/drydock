import { CronExpressionParser } from 'cron-parser';
import type Joi from 'joi';

const DUPLICATE_VALUES_ERROR = 'duplicate values found';

function parseError(expression: string): string | undefined {
  try {
    CronExpressionParser.parse(expression);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

function isValidCron(value: string): boolean {
  const failure = parseError(value);
  if (failure === undefined) {
    return true;
  }
  if (!failure.includes(DUPLICATE_VALUES_ERROR)) {
    return false;
  }
  // The duplicate error only comes after the field count has been accepted.
  const fields = value.trim().split(/\s+/);
  return fields.every((field, index) =>
    field.split(',').every((item) => {
      const probe = fields.map((_, i) => (i === index ? item : '*')).join(' ');
      return parseError(probe) === undefined;
    }),
  );
}

/**
 * Extends a Joi instance with a `string().cron()` rule that rejects values
 * that aren't a cron expression. In-repo replacement for the abandoned
 * `joi-cron-expression` package, which parsed with its own bundled
 * cron-parser v2.
 *
 * Validation now uses the app's own cron-parser v5, so the expression syntax
 * matches the rest of the app. Against v2 it additionally accepts `@annually`
 * and `5L`-style last-weekday fields, and no longer accepts a blank value.
 *
 * v5 also rejects a field whose list items overlap (`9,9`, `1,*`), which
 * v2 and node-cron (the scheduler that runs the value) both accept. Those are
 * still accepted here: on that specific error each list item is validated on
 * its own, so a genuinely invalid item is still rejected.
 */
export default function joiCron(joi: typeof Joi) {
  return joi.extend({
    type: 'string',
    base: joi.string(),
    messages: {
      'string.cron': '"{{#value}}" must be a cron expression',
    },
    rules: {
      cron: {
        validate(value: string, { error }) {
          return isValidCron(value) ? value : error('string.cron', { value });
        },
      },
    },
  });
}
