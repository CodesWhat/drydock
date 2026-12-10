import { beforeEach, describe, expect, test } from 'vitest';
import { openApiDocument } from './openapi.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';

type MutableOpenApiDocument = {
  paths: Record<string, unknown>;
  components: { schemas: Record<string, unknown> };
};

const mutableOpenApiDocument = openApiDocument as unknown as MutableOpenApiDocument;
const originalPaths = structuredClone(mutableOpenApiDocument.paths);
const originalSchemas = structuredClone(mutableOpenApiDocument.components.schemas);

function setJsonContractSchema(schema: unknown) {
  mutableOpenApiDocument.paths = {
    '/contract': { get: { responses: { '200': { content: { 'application/json': { schema } } } } } },
  };
  mutableOpenApiDocument.components.schemas = {};
}

function validate(payload: unknown) {
  return validateOpenApiJsonResponse({
    path: '/contract',
    method: 'get',
    statusCode: '200',
    payload,
  });
}

beforeEach(() => {
  mutableOpenApiDocument.paths = structuredClone(originalPaths);
  mutableOpenApiDocument.components.schemas = structuredClone(originalSchemas);
});

describe('validateOpenApiJsonResponse root payload errors', () => {
  test('reports a root type mismatch at the document root path', () => {
    setJsonContractSchema({ type: 'number' });
    expect(validate('text')).toEqual({
      valid: false,
      errors: ['$: expected number, got string'],
    });
  });

  test('reports an undefined payload as a missing payload', () => {
    setJsonContractSchema({ type: 'string' });
    expect(validate(undefined)).toEqual({
      valid: false,
      errors: ['$.payload: is required'],
    });
  });

  test('accepts a valid payload with no errors', () => {
    setJsonContractSchema({ type: 'string' });
    expect(validate('text')).toEqual({ valid: true, errors: [] });
  });
});

describe('validateOpenApiJsonResponse pattern errors', () => {
  test('quotes the pattern as JSON so backslashes are escaped', () => {
    setJsonContractSchema({
      type: 'object',
      properties: { code: { type: 'string', pattern: '^\\d+$' } },
    });
    expect(validate({ code: 'abc' })).toEqual({
      valid: false,
      errors: ['$.code: must match pattern "^\\\\d+$"'],
    });
  });
});
