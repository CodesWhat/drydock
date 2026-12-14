import { describe, expect, test } from 'vitest';
import { API_ERROR_CODES } from './error-codes.js';
import { openApiSchemas } from './openapi/schemas.js';

const allCodes = Object.values(API_ERROR_CODES);

describe('API error codes', () => {
  test('every code is lowercase kebab-case and unique', () => {
    for (const code of allCodes) {
      expect(code).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
    }
    expect(new Set(allCodes).size).toBe(allCodes.length);
  });

  test('ErrorResponse schema enum matches the TS enum exactly', () => {
    const schemaEnum = openApiSchemas.ErrorResponse.properties.code.enum;

    const missingFromSchema = allCodes.filter((code) => !schemaEnum.includes(code));
    const missingFromEnum = schemaEnum.filter(
      (code) => !(allCodes as readonly string[]).includes(code),
    );

    expect(missingFromSchema).toStrictEqual([]);
    expect(missingFromEnum).toStrictEqual([]);
    expect(schemaEnum).toHaveLength(allCodes.length);
  });

  test('PreviewErrorResponse schema enum is the preview subset of the TS enum', () => {
    const previewEnum = openApiSchemas.PreviewErrorResponse.properties.code.enum;

    expect([...previewEnum].sort()).toStrictEqual(
      [
        API_ERROR_CODES.CONTAINER_NOT_FOUND,
        API_ERROR_CODES.CONTAINER_RUNTIME_NOT_FOUND,
        API_ERROR_CODES.MANIFEST_FETCH_FAILED,
        API_ERROR_CODES.NO_TRIGGER_CONFIGURED,
        API_ERROR_CODES.PREVIEW_RUNTIME_ERROR,
        API_ERROR_CODES.REGISTRY_AUTH_FAILED,
        API_ERROR_CODES.REGISTRY_NETWORK_ERROR,
        API_ERROR_CODES.REGISTRY_NOT_FOUND,
      ].sort(),
    );
  });
});
