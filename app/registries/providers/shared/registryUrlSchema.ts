import type Joi from 'joi';
import { hasUrlCredentials } from '../../../util/url-credentials.js';

/**
 * A registry URL option. Credentials never belong in the URL: it is echoed in logs and API
 * responses, so they go in the dedicated authentication options instead.
 */
export function getRegistryUrlSchema(joi: typeof Joi): Joi.StringSchema {
  return joi
    .string()
    .uri()
    .custom((value: string, helpers) =>
      hasUrlCredentials(value) ? helpers.error('url.credentials') : value,
    )
    .messages({
      'url.credentials':
        '{{#label}} must not contain credentials (user:password@). Use the registry authentication options instead',
    });
}
