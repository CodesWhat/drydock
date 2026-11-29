import { CronExpressionParser } from 'cron-parser';
import type Joi from 'joi';

/**
 * Extends a Joi instance with a `string().cron()` rule that rejects values
 * that aren't a cron expression. In-repo replacement for the abandoned
 * `joi-cron-expression` package, which parsed with its own bundled
 * cron-parser v2.
 *
 * Validation now uses the app's own cron-parser v5, so the expression syntax
 * matches the rest of the app. Against v2 it additionally accepts `@annually`
 * and `5L`-style last-weekday fields, and no longer accepts a blank value.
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
          try {
            CronExpressionParser.parse(value);
          } catch {
            return error('string.cron', { value });
          }
          return value;
        },
      },
    },
  });
}
