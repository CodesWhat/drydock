import type { OpenApiDocument, OpenApiSchema } from '@/services/openapi';
import {
  type ApiOperation,
  buildCurl,
  buildExample,
  buildSchemaTree,
  buildTryItUrl,
  canTryIt,
  dereference,
  filterOperations,
  groupOperations,
  listOperations,
  methodTone,
  missingRequiredParameters,
  refLabel,
  resolveRef,
  statusTone,
  tryItParameters,
  UNTAGGED,
} from '@/utils/openapi-explorer';
import { makeOpenApiFixture } from '../helpers/openapi-fixture';

const ORIGIN = 'https://dd.example.com';

function docWith(schemas: Record<string, OpenApiSchema>): OpenApiDocument {
  return {
    openapi: '3.1.0',
    info: { title: 't', version: '1' },
    paths: {},
    components: { schemas },
  };
}

function operationOf(doc: OpenApiDocument, key: string): ApiOperation {
  const operation = listOperations(doc).find((candidate) => candidate.key === key);
  if (!operation) {
    throw new Error(`no operation ${key}`);
  }
  return operation;
}

describe('resolveRef', () => {
  const doc = makeOpenApiFixture();

  it('follows a local pointer to an object', () => {
    expect(resolveRef<OpenApiSchema>(doc, '#/components/schemas/AppInfo')?.required).toEqual([
      'name',
    ]);
  });

  it('unescapes ~1 and ~0 in a segment', () => {
    const odd = {
      ...docWith({}),
      paths: { '/a~b': { get: { responses: {} } } },
    } as OpenApiDocument;
    expect(resolveRef(odd, '#/paths/~1a~0b')).toBeDefined();
  });

  it('is undefined for a pointer that is not local', () => {
    expect(resolveRef(doc, 'https://example.com/schema.json')).toBeUndefined();
    expect(resolveRef(doc, 'other.json#/components/schemas/AppInfo')).toBeUndefined();
  });

  it('is undefined for a missing segment', () => {
    expect(resolveRef(doc, '#/components/schemas/Nope')).toBeUndefined();
  });

  it('is undefined when the pointer runs through a primitive or null', () => {
    expect(resolveRef(doc, '#/info/title/deeper')).toBeUndefined();
    expect(resolveRef({ ...doc, gone: null } as OpenApiDocument, '#/gone/deeper')).toBeUndefined();
  });

  it('is undefined when the pointer ends on a primitive or null', () => {
    expect(resolveRef(doc, '#/info/title')).toBeUndefined();
    expect(resolveRef({ ...doc, gone: null } as OpenApiDocument, '#/gone')).toBeUndefined();
  });

  it('does not reach inherited properties', () => {
    expect(resolveRef(doc, '#/__proto__')).toBeUndefined();
    expect(resolveRef(doc, '#/components/schemas/constructor')).toBeUndefined();
  });
});

describe('dereference', () => {
  const doc = docWith({
    A: { $ref: '#/components/schemas/B' },
    B: { type: 'string' },
    Loop1: { $ref: '#/components/schemas/Loop2' },
    Loop2: { $ref: '#/components/schemas/Loop1' },
  });

  it('returns undefined for undefined', () => {
    expect(dereference(doc, undefined)).toBeUndefined();
  });

  it('returns a node with no $ref as it is', () => {
    const node: OpenApiSchema = { type: 'integer' };
    expect(dereference(doc, node)).toBe(node);
  });

  it('follows a chain of $refs to the end', () => {
    expect(dereference(doc, { $ref: '#/components/schemas/A' })).toEqual({ type: 'string' });
  });

  it('gives up on a chain that loops', () => {
    expect(dereference(doc, { $ref: '#/components/schemas/Loop1' })).toBeUndefined();
  });

  it('gives up on a $ref that points at nothing', () => {
    expect(dereference(doc, { $ref: '#/components/schemas/Nope' })).toBeUndefined();
  });
});

describe('refLabel', () => {
  it('is the last segment of the pointer', () => {
    expect(refLabel('#/components/schemas/ErrorResponse')).toBe('ErrorResponse');
  });
});

describe('listOperations', () => {
  const doc = makeOpenApiFixture();
  const operations = listOperations(doc);

  it('lists every operation in path order, then method order', () => {
    expect(operations.map((operation) => operation.key)).toEqual([
      'GET /api/v1/app',
      'GET /api/v1/containers',
      'POST /api/v1/containers',
      'GET /api/v1/containers/{id}',
      'DELETE /api/v1/containers/{id}',
      'GET /api/v1/events',
      'POST /api/v1/webhook/watch',
      'GET /api/v1/comments',
    ]);
  });

  it('carries the summary, description, ids, tags and the server scope annotations', () => {
    const app = operationOf(doc, 'GET /api/v1/app');
    expect(app).toMatchObject({
      method: 'GET',
      path: '/api/v1/app',
      operationId: 'getAppInfo',
      summary: 'Get application information',
      tags: ['System'],
      deprecated: false,
      scope: 'read',
      minRole: 'viewer',
    });
    expect(app.description).toContain('<b>not html</b>');
  });

  it('marks a deprecated operation and defaults tags to none', () => {
    expect(operationOf(doc, 'DELETE /api/v1/containers/{id}').deprecated).toBe(true);
    expect(operationOf(doc, 'GET /api/v1/comments').tags).toEqual([]);
  });

  it('describes parameters, including a path-level $ref, array types and enums', () => {
    const parameters = operationOf(doc, 'GET /api/v1/containers/{id}').parameters;
    expect(parameters.map((parameter) => parameter.key)).toEqual([
      'path:id',
      'query:include',
      'header:X-Trace',
    ]);
    expect(parameters[0]).toMatchObject({
      name: 'id',
      in: 'path',
      required: true,
      description: 'Container identifier',
      type: 'string',
    });
    expect(parameters[1]).toMatchObject({
      required: false,
      deprecated: false,
      type: 'array<string>',
    });

    const listParameters = operationOf(doc, 'GET /api/v1/containers').parameters;
    expect(listParameters[0].enumValues).toEqual(['running', 'exited']);
    expect(listParameters[1]).toMatchObject({ type: 'integer', required: true });
  });

  it('lets an operation parameter replace a path-level one with the same name and location', () => {
    const custom: OpenApiDocument = {
      ...docWith({}),
      paths: {
        '/x/{id}': {
          parameters: [
            { name: 'id', in: 'path', required: true, description: 'from path' },
            { $ref: '#/components/parameters/Missing' },
          ],
          get: {
            parameters: [
              { name: 'id', in: 'path', required: true, description: 'from op', deprecated: true },
            ],
            responses: {},
          },
        },
      },
    };
    const parameters = operationOf(custom, 'GET /x/{id}').parameters;
    expect(parameters).toHaveLength(1);
    expect(parameters[0]).toMatchObject({ description: 'from op', deprecated: true, type: 'any' });
    expect(parameters[0].enumValues).toBeUndefined();
  });

  it('picks the JSON content of a request body and keeps whether it is required', () => {
    const body = operationOf(doc, 'POST /api/v1/containers').requestBody;
    expect(body).toMatchObject({
      contentType: 'application/json',
      description: 'The container to create',
      required: true,
    });
    expect(body?.schema?.properties).toBeDefined();
  });

  it('has no request body when there is none, or none with content', () => {
    expect(operationOf(doc, 'GET /api/v1/app').requestBody).toBeUndefined();
    const custom: OpenApiDocument = {
      ...docWith({}),
      paths: { '/x': { post: { requestBody: { description: 'empty' }, responses: {} } } },
    };
    expect(operationOf(custom, 'POST /x').requestBody).toBeUndefined();
  });

  it('falls back to the first content type when none is JSON', () => {
    const custom: OpenApiDocument = {
      ...docWith({}),
      paths: {
        '/x': {
          post: {
            requestBody: {
              content: { 'text/plain': { schema: { type: 'string' } }, 'image/png': {} },
            },
            responses: {},
          },
        },
      },
    };
    expect(operationOf(custom, 'POST /x').requestBody?.contentType).toBe('text/plain');
  });

  it('sorts responses by status and reads their content', () => {
    const responses = operationOf(doc, 'GET /api/v1/app').responses;
    expect(responses.map((response) => response.status)).toEqual(['200', '401']);
    expect(responses[0]).toMatchObject({
      description: 'Application metadata',
      contentType: 'application/json',
    });
    expect(responses[0].schema).toEqual({ $ref: '#/components/schemas/AppInfo' });
    expect(operationOf(doc, 'GET /api/v1/containers').responses[0].contentType).toBeUndefined();
  });

  it('tolerates a response that does not resolve and an operation with none', () => {
    const custom: OpenApiDocument = {
      ...docWith({}),
      paths: {
        '/x': { get: { responses: { '200': { $ref: '#/components/responses/Gone' } } } },
        '/y': { get: {} },
      },
    };
    expect(operationOf(custom, 'GET /x').responses).toEqual([
      { status: '200', description: '', contentType: undefined, schema: undefined },
    ]);
    expect(operationOf(custom, 'GET /y').responses).toEqual([]);
  });

  it('ignores path item keys that are not operations', () => {
    const custom = {
      ...docWith({}),
      paths: { '/x': { summary: 'not an op', get: { responses: {} } } },
    } as OpenApiDocument;
    expect(listOperations(custom)).toHaveLength(1);
  });
});

describe('groupOperations', () => {
  const doc = makeOpenApiFixture();
  const operations = listOperations(doc);

  it('orders groups by the document tags, drops empty ones and puts untagged last', () => {
    const groups = groupOperations(doc, operations);
    expect(groups.map((group) => group.tag)).toEqual([
      'System',
      'Containers',
      'Realtime',
      UNTAGGED,
    ]);
    expect(groups[0].description).toBe('Health and metadata');
  });

  it('lists an operation with several tags under each of them', () => {
    const groups = groupOperations(doc, operations);
    const keys = (tag: string) =>
      groups.find((group) => group.tag === tag)?.operations.map((operation) => operation.key);
    expect(keys('System')).toEqual(['GET /api/v1/app', 'POST /api/v1/webhook/watch']);
    expect(keys('Containers')).toContain('POST /api/v1/webhook/watch');
    expect(keys(UNTAGGED)).toEqual(['GET /api/v1/comments']);
  });

  it('keeps a tag the document uses but never declared, after the declared ones', () => {
    const custom: OpenApiDocument = {
      ...docWith({}),
      tags: [{ name: 'Declared' }],
      paths: {
        '/a': { get: { tags: ['Undeclared'], responses: {} } },
        '/b': { get: { tags: ['Declared'], responses: {} } },
      },
    };
    const groups = groupOperations(custom, listOperations(custom));
    expect(groups.map((group) => group.tag)).toEqual(['Declared', 'Undeclared']);
  });

  it('works without a tags list and leaves only the groups a filter matched', () => {
    const custom = { ...doc, tags: undefined } as OpenApiDocument;
    const groups = groupOperations(custom, filterOperations(operations, 'events'));
    expect(groups.map((group) => group.tag)).toEqual(['Realtime']);
  });
});

describe('filterOperations', () => {
  const operations = listOperations(makeOpenApiFixture());

  it('keeps everything for an empty or blank query', () => {
    expect(filterOperations(operations, '')).toBe(operations);
    expect(filterOperations(operations, '   ')).toBe(operations);
  });

  it('matches on path', () => {
    expect(filterOperations(operations, '/api/v1/events').map((o) => o.key)).toEqual([
      'GET /api/v1/events',
    ]);
  });

  it('matches on summary, ignoring case and surrounding space', () => {
    expect(filterOperations(operations, '  LIST CONTAINERS ').map((o) => o.key)).toEqual([
      'GET /api/v1/containers',
    ]);
  });

  it('matches on operationId', () => {
    expect(filterOperations(operations, 'webhookwatchall').map((o) => o.key)).toEqual([
      'POST /api/v1/webhook/watch',
    ]);
  });

  it('matches nothing for an unknown term and survives operations with no summary', () => {
    expect(filterOperations(operations, 'zzz-no-such')).toEqual([]);
    const bare: ApiOperation = { ...operations[0], summary: undefined, operationId: undefined };
    expect(filterOperations([bare], 'zzz')).toEqual([]);
  });
});

describe('buildSchemaTree', () => {
  const doc = makeOpenApiFixture();

  it('expands an object into its properties and flags the required ones', () => {
    const tree = buildSchemaTree(doc, { $ref: '#/components/schemas/ErrorResponse' });
    expect(tree).toMatchObject({ label: 'object', refName: 'ErrorResponse', circular: false });
    expect(tree.children.map((child) => [child.key, child.required])).toEqual([
      ['error', true],
      ['code', false],
    ]);
  });

  it('carries the enum values of the ErrorResponse code', () => {
    const tree = buildSchemaTree(doc, { $ref: '#/components/schemas/ErrorResponse' });
    const code = tree.children.find((child) => child.key === 'code');
    expect(code?.enumValues).toEqual(['bad-request', 'not-found', 'rate-limited']);
    expect(code?.description).toBe('Machine-readable error code.');
  });

  it('stops at a recursive $ref instead of expanding it forever', () => {
    const tree = buildSchemaTree(doc, { $ref: '#/components/schemas/Comment' });
    const replies = tree.children.find((child) => child.key === 'replies');
    expect(replies?.label).toBe('array');
    const items = replies?.children[0];
    expect(items).toMatchObject({
      key: 'items',
      circular: true,
      refName: 'Comment',
      unresolved: false,
      children: [],
    });
  });

  it('terminates on a schema that refers to itself and on a mutual cycle', () => {
    const cyclic = docWith({
      Self: { type: 'object', properties: { me: { $ref: '#/components/schemas/Self' } } },
      A: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' } } },
      B: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
    });
    const self = buildSchemaTree(cyclic, { $ref: '#/components/schemas/Self' });
    expect(self.children[0]).toMatchObject({ key: 'me', circular: true });

    const mutual = buildSchemaTree(cyclic, { $ref: '#/components/schemas/A' });
    expect(mutual.children[0].children[0]).toMatchObject({ key: 'a', circular: true });
  });

  it('expands the same component twice when it is a sibling, not an ancestor', () => {
    const shared = docWith({
      Leaf: { type: 'string' },
      Pair: {
        type: 'object',
        properties: {
          left: { $ref: '#/components/schemas/Leaf' },
          right: { $ref: '#/components/schemas/Leaf' },
        },
      },
    });
    const tree = buildSchemaTree(shared, { $ref: '#/components/schemas/Pair' });
    expect(tree.children.map((child) => child.circular)).toEqual([false, false]);
    expect(tree.children.map((child) => child.refName)).toEqual(['Leaf', 'Leaf']);
  });

  it('flags a $ref that resolves to nothing', () => {
    const tree = buildSchemaTree(doc, { $ref: '#/components/schemas/Nope' });
    expect(tree).toMatchObject({
      unresolved: true,
      circular: false,
      refName: 'Nope',
      children: [],
    });
  });

  it('takes the root key it is given', () => {
    expect(buildSchemaTree(doc, { type: 'string' }, 'root').key).toBe('root');
  });

  it('merges allOf members into one set of children, with their own required flags', () => {
    const merged = docWith({
      Base: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    });
    const tree = buildSchemaTree(merged, {
      allOf: [
        { $ref: '#/components/schemas/Base' },
        { type: 'object', properties: { extra: { type: 'integer' } } },
      ],
      properties: { own: { type: 'boolean' } },
    });
    expect(tree.label).toBe('object');
    expect(tree.children.map((child) => [child.key, child.required])).toEqual([
      ['id', true],
      ['extra', false],
      ['own', false],
    ]);
  });

  it('lists oneOf and anyOf variants and a typed additionalProperties', () => {
    const tree = buildSchemaTree(doc, {
      oneOf: [{ type: 'string' }, { type: 'integer' }],
      anyOf: [{ type: 'boolean' }],
      additionalProperties: { type: 'string' },
    });
    expect(tree.label).toBe('oneOf');
    expect(tree.children.map((child) => [child.key, child.label])).toEqual([
      ['additionalProperties', 'string'],
      ['#1', 'string'],
      ['#2', 'integer'],
      ['#3', 'boolean'],
    ]);
  });

  it('does not add a child for additionalProperties: true', () => {
    expect(buildSchemaTree(doc, { type: 'object', additionalProperties: true }).children).toEqual(
      [],
    );
  });

  it.each([
    ['declared type', { type: 'integer' }, 'integer'],
    ['type list', { type: ['string', 'null'] }, 'string | null'],
    ['nullable', { type: 'string', nullable: true }, 'string | null'],
    ['nullable already in the list', { type: ['string', 'null'], nullable: true }, 'string | null'],
    ['properties', { properties: {} }, 'object'],
    ['allOf', { allOf: [] }, 'object'],
    ['items', { items: { type: 'string' } }, 'array'],
    ['oneOf', { oneOf: [] }, 'oneOf'],
    ['anyOf', { anyOf: [] }, 'anyOf'],
    ['nothing to go on', {}, 'any'],
  ] as Array<[string, OpenApiSchema, string]>)('labels %s', (_name, schema, label) => {
    expect(buildSchemaTree(doc, schema).label).toBe(label);
  });

  it('carries format, description and a const as the only value', () => {
    const tree = buildSchemaTree(doc, {
      type: 'string',
      format: 'date-time',
      description: 'When',
      const: 'fixed',
    });
    expect(tree).toMatchObject({ format: 'date-time', description: 'When', enumValues: ['fixed'] });
  });
});

describe('buildExample', () => {
  const doc = makeOpenApiFixture();

  it('resolves a $ref and ends a cycle at null', () => {
    expect(buildExample(doc, { $ref: '#/components/schemas/AppInfo' })).toEqual({
      name: 'string',
      version: 'string',
    });
    expect(buildExample(doc, { $ref: '#/components/schemas/Comment' })).toEqual({
      text: 'string',
      replies: [null],
    });
  });

  it('is null for a $ref that resolves to nothing', () => {
    expect(buildExample(doc, { $ref: '#/components/schemas/Nope' })).toBeNull();
  });

  it('prefers an example, then a default, then a const, then the first enum value', () => {
    expect(buildExample(doc, { type: 'string', example: 'e', default: 'd' })).toBe('e');
    expect(buildExample(doc, { type: 'string', default: 'd', enum: ['x'] })).toBe('d');
    expect(buildExample(doc, { type: 'string', const: 'c', enum: ['x'] })).toBe('c');
    expect(buildExample(doc, { type: 'string', enum: ['x', 'y'] })).toBe('x');
  });

  it('falls through an empty enum to the type', () => {
    expect(buildExample(doc, { type: 'integer', enum: [] })).toBe(0);
  });

  it('takes the first oneOf or anyOf variant', () => {
    expect(buildExample(doc, { oneOf: [{ type: 'boolean' }, { type: 'string' }] })).toBe(false);
    expect(buildExample(doc, { anyOf: [{ type: 'integer' }] })).toBe(0);
  });

  it('merges allOf objects with the schema own properties', () => {
    expect(
      buildExample(doc, {
        allOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'string' }],
        properties: { b: { type: 'integer' } },
      }),
    ).toEqual({ a: 'string', b: 0 });
  });

  it('builds objects, with or without a declared type, and arrays', () => {
    expect(buildExample(doc, { type: 'object', properties: { n: { type: 'number' } } })).toEqual({
      n: 0,
    });
    expect(buildExample(doc, { properties: { ok: { type: 'boolean' } } })).toEqual({ ok: false });
    expect(buildExample(doc, { type: 'object' })).toEqual({});
    expect(buildExample(doc, { type: 'array', items: { type: 'string' } })).toEqual(['string']);
    expect(buildExample(doc, { type: 'array' })).toEqual([]);
  });

  it('uses the first non-null type of a type list', () => {
    expect(buildExample(doc, { type: ['null', 'string'] })).toBe('string');
  });

  it('is null when nothing says what the value is', () => {
    expect(buildExample(doc, {})).toBeNull();
    expect(buildExample(doc, { type: 'null' })).toBeNull();
  });
});

describe('buildCurl', () => {
  const doc = makeOpenApiFixture();

  it('builds a bare GET with a key placeholder where the operation accepts a key', () => {
    expect(buildCurl(doc, operationOf(doc, 'GET /api/v1/app'), ORIGIN)).toBe(
      "curl 'https://dd.example.com/api/v1/app' \\\n  -H 'Authorization: Bearer ddk_<your-api-key>'",
    );
  });

  it('leaves out the key header where the document default is session-only', () => {
    const curl = buildCurl(doc, operationOf(doc, 'GET /api/v1/containers'), ORIGIN);
    expect(curl).not.toContain('Authorization');
    expect(curl).toBe("curl 'https://dd.example.com/api/v1/containers?limit=<limit>'");
  });

  it('puts path parameters, required headers and the method in place', () => {
    const curl = buildCurl(doc, operationOf(doc, 'GET /api/v1/containers/{id}'), ORIGIN);
    expect(curl).toBe(
      "curl 'https://dd.example.com/api/v1/containers/<id>' \\\n  -H 'X-Trace: <X-Trace>'",
    );
    expect(buildCurl(doc, operationOf(doc, 'DELETE /api/v1/containers/{id}'), ORIGIN)).toBe(
      "curl -X DELETE 'https://dd.example.com/api/v1/containers/<id>' \\\n  -H 'Authorization: Bearer ddk_<your-api-key>'",
    );
  });

  it('adds the content type and an example body for a JSON request body', () => {
    expect(buildCurl(doc, operationOf(doc, 'POST /api/v1/containers'), ORIGIN)).toBe(
      [
        "curl -X POST 'https://dd.example.com/api/v1/containers'",
        "-H 'Authorization: Bearer ddk_<your-api-key>'",
        "-H 'Content-Type: application/json'",
        `-d '{"name":"web","count":0}'`,
      ].join(' \\\n  '),
    );
  });

  it('sends an empty object for a JSON body with no schema, and no body for other types', () => {
    const custom: OpenApiDocument = {
      ...docWith({}),
      paths: {
        '/json': {
          post: { requestBody: { content: { 'application/json': {} } }, responses: {} },
        },
        '/text': {
          post: {
            requestBody: { content: { 'text/plain': { schema: { type: 'string' } } } },
            responses: {},
          },
        },
      },
    };
    expect(buildCurl(custom, operationOf(custom, 'POST /json'), ORIGIN)).toContain("-d '{}'");
    const text = buildCurl(custom, operationOf(custom, 'POST /text'), ORIGIN);
    expect(text).toContain("-H 'Content-Type: text/plain'");
    expect(text).not.toContain('-d ');
  });

  it('quotes a single quote in the origin so the command stays one argument', () => {
    expect(buildCurl(doc, operationOf(doc, 'GET /api/v1/events'), "https://a'b")).toBe(
      "curl 'https://a'\\''b/api/v1/events'",
    );
  });

  it('treats an operation with no security of its own and no document default as keyless', () => {
    const custom = { ...doc, security: undefined } as OpenApiDocument;
    expect(buildCurl(custom, operationOf(custom, 'GET /api/v1/events'), ORIGIN)).not.toContain(
      'Authorization',
    );
  });

  it('leaves out the key header on an operation that authenticates another way', () => {
    expect(buildCurl(doc, operationOf(doc, 'POST /api/v1/webhook/watch'), ORIGIN)).not.toContain(
      'Authorization',
    );
  });
});

describe('try-it', () => {
  const doc = makeOpenApiFixture();

  it('is offered for GET only, and not for an event stream', () => {
    expect(canTryIt(operationOf(doc, 'GET /api/v1/app'))).toBe(true);
    expect(canTryIt(operationOf(doc, 'POST /api/v1/containers'))).toBe(false);
    expect(canTryIt(operationOf(doc, 'DELETE /api/v1/containers/{id}'))).toBe(false);
    expect(canTryIt(operationOf(doc, 'GET /api/v1/events'))).toBe(false);
  });

  it('builds no URL for an operation that is not eligible', () => {
    expect(buildTryItUrl(operationOf(doc, 'POST /api/v1/containers'), {})).toBeNull();
    expect(buildTryItUrl(operationOf(doc, 'GET /api/v1/events'), {})).toBeNull();
  });

  it('asks only for path and query parameters', () => {
    expect(
      tryItParameters(operationOf(doc, 'GET /api/v1/containers/{id}')).map((p) => p.key),
    ).toEqual(['path:id', 'query:include']);
  });

  it('lists the required parameters that have no value yet', () => {
    const operation = operationOf(doc, 'GET /api/v1/containers/{id}');
    expect(missingRequiredParameters(operation, {}).map((p) => p.name)).toEqual(['id']);
    expect(missingRequiredParameters(operation, { 'path:id': '   ' }).map((p) => p.name)).toEqual([
      'id',
    ]);
    expect(missingRequiredParameters(operation, { 'path:id': 'abc' })).toEqual([]);
  });

  it('builds the path with an encoded path parameter and only the filled query parameters', () => {
    const operation = operationOf(doc, 'GET /api/v1/containers/{id}');
    expect(buildTryItUrl(operation, { 'path:id': ' a/b c ', 'query:include': 'x y' })).toBe(
      '/api/v1/containers/a%2Fb%20c?include=x+y',
    );
    expect(buildTryItUrl(operation, { 'path:id': 'abc', 'query:include': '  ' })).toBe(
      '/api/v1/containers/abc',
    );
  });

  it('builds a plain path for an operation with no parameters', () => {
    expect(buildTryItUrl(operationOf(doc, 'GET /api/v1/app'), {})).toBe('/api/v1/app');
  });

  it('leaves a path placeholder empty when it has no value', () => {
    expect(buildTryItUrl(operationOf(doc, 'GET /api/v1/containers/{id}'), {})).toBe(
      '/api/v1/containers/',
    );
  });
});

describe('tones', () => {
  it('maps methods to a tone and falls back to neutral', () => {
    expect(methodTone('GET')).toBe('info');
    expect(methodTone('POST')).toBe('success');
    expect(methodTone('PUT')).toBe('warning');
    expect(methodTone('PATCH')).toBe('warning');
    expect(methodTone('DELETE')).toBe('danger');
    expect(methodTone('TRACE')).toBe('neutral');
  });

  it('maps a status by its first digit', () => {
    expect(statusTone(200)).toBe('success');
    expect(statusTone('3XX')).toBe('info');
    expect(statusTone('404')).toBe('warning');
    expect(statusTone(503)).toBe('danger');
    expect(statusTone('default')).toBe('neutral');
  });
});
