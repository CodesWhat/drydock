import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveLocalRef, validateOpenApiDocument } from './api-client-check.mjs';

function makeDocument(overrides = {}) {
  return {
    openapi: '3.1.0',
    info: { title: 'Test API', version: '1.0.0' },
    paths: {
      '/things/{id}': {
        get: {
          operationId: 'getThing',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'A thing',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Thing' } } },
            },
            404: {
              description: 'Not found',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Thing: {
          type: 'object',
          properties: { id: { type: 'string' }, parent: { $ref: '#/components/schemas/Thing' } },
          required: ['id'],
        },
        Error: {
          type: 'object',
          properties: { code: { type: 'string', enum: ['not-found'] } },
        },
      },
    },
    ...overrides,
  };
}

test('accepts a sound document, including a schema that refers to itself', () => {
  assert.deepEqual(validateOpenApiDocument(makeDocument()), []);
});

test('reports a $ref that does not resolve, with the path it sits at', () => {
  const doc = makeDocument();
  doc.components.schemas.Thing.properties.owner = { $ref: '#/components/schemas/Missing' };

  const problems = validateOpenApiDocument(doc);

  assert.equal(problems.length, 1);
  assert.match(problems[0], /^#\/components\/schemas\/Thing\/properties\/owner: /u);
  assert.match(problems[0], /"#\/components\/schemas\/Missing" does not resolve/u);
});

test('reports a $ref inside an operation response', () => {
  const doc = makeDocument();
  doc.paths['/things/{id}'].get.responses[200].content['application/json'].schema = {
    $ref: '#/components/schemas/Nope',
  };

  const problems = validateOpenApiDocument(doc);

  assert.equal(problems.length, 1);
  assert.match(problems[0], /paths\/~1things~1\{id\}\/get\/responses\/200/u);
});

test('reports a $ref that is not local', () => {
  const doc = makeDocument();
  doc.components.schemas.Thing.properties.owner = { $ref: 'other.json#/Owner' };

  const problems = validateOpenApiDocument(doc);

  assert.equal(problems.length, 1);
  assert.match(problems[0], /not a local reference/u);
});

test('resolves pointer escapes and percent encoding', () => {
  const doc = { paths: { '/a/b': { ok: true } }, 'x y': { value: 1 } };

  assert.deepEqual(resolveLocalRef(doc, '#/paths/~1a~1b'), {
    found: true,
    value: { ok: true },
  });
  assert.deepEqual(resolveLocalRef(doc, '#/x%20y/value'), { found: true, value: 1 });
  assert.deepEqual(resolveLocalRef(doc, '#/paths/~1a'), { found: false });
  assert.deepEqual(resolveLocalRef(doc, '#/constructor'), { found: false });
});

test('reports a loop of $ref aliases and still terminates', () => {
  const doc = makeDocument();
  doc.components.schemas.A = { $ref: '#/components/schemas/B' };
  doc.components.schemas.B = { $ref: '#/components/schemas/A' };

  const problems = validateOpenApiDocument(doc);

  assert.ok(problems.length >= 1);
  assert.ok(
    problems.every((problem) => /loops without reaching a schema/u.test(problem)),
    problems.join('\n'),
  );
  assert.match(
    problems[0],
    /^#\/components\/schemas\/A: .*#\/components\/schemas\/B -> #\/components\/schemas\/A -> #\/components\/schemas\/B$/u,
  );
});

test('terminates on a document whose objects contain themselves', () => {
  const doc = makeDocument();
  doc.components.schemas.Thing.properties.self = doc.components.schemas.Thing;

  assert.doesNotThrow(() => validateOpenApiDocument(doc));
});

test('rejects a document that is not OpenAPI 3.x', () => {
  const swagger = validateOpenApiDocument(makeDocument({ openapi: undefined, swagger: '2.0' }));
  const wrongVersion = validateOpenApiDocument(makeDocument({ openapi: '2.0.0' }));

  assert.match(swagger.join('\n'), /#\/openapi: expected a 3\.x version/u);
  assert.match(wrongVersion.join('\n'), /#\/openapi: expected a 3\.x version/u);
  assert.deepEqual(validateOpenApiDocument(null), ['#: the document must be a JSON object']);
});

test('requires info and paths', () => {
  const problems = validateOpenApiDocument({ openapi: '3.1.0' });

  assert.deepEqual(problems, ['#/info: required', '#/paths: required']);
});

test('reports an operation with no responses', () => {
  const doc = makeDocument();
  doc.paths['/things/{id}'].get.responses = {};

  assert.match(validateOpenApiDocument(doc).join('\n'), /needs at least one response/u);
});

test('reports duplicate operation ids', () => {
  const doc = makeDocument();
  doc.paths['/other/{id}'] = structuredClone(doc.paths['/things/{id}']);

  const problems = validateOpenApiDocument(doc);

  assert.equal(problems.length, 1);
  assert.match(problems[0], /operationId: "getThing" is already used by/u);
});

test('reports path parameters that are not declared, or not in the path', () => {
  const missing = makeDocument();
  missing.paths['/things/{id}'].get.parameters = [];
  const extra = makeDocument();
  extra.paths['/things/{id}'].get.parameters.push({
    name: 'slug',
    in: 'path',
    required: true,
    schema: { type: 'string' },
  });

  assert.match(
    validateOpenApiDocument(missing).join('\n'),
    /path parameter \{id\} is not declared/u,
  );
  assert.match(
    validateOpenApiDocument(extra).join('\n'),
    /path parameter "slug" does not appear in \/things\/\{id\}/u,
  );
});

test('accepts a path parameter declared on the path item or by reference', () => {
  const doc = makeDocument();
  doc.components.parameters = {
    ThingId: { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
  };
  doc.paths['/things/{id}'].get.parameters = [{ $ref: '#/components/parameters/ThingId' }];
  assert.deepEqual(validateOpenApiDocument(doc), []);

  doc.paths['/things/{id}'].get.parameters = [];
  doc.paths['/things/{id}'].parameters = [{ $ref: '#/components/parameters/ThingId' }];
  assert.deepEqual(validateOpenApiDocument(doc), []);
});

test('reports invalid schema keywords', () => {
  const doc = makeDocument();
  doc.components.schemas.Thing.properties.count = { type: 'int' };
  doc.components.schemas.Thing.properties.tags = { type: 'array', items: 'string' };
  doc.components.schemas.Thing.properties.kind = { type: 'string', enum: [] };
  doc.components.schemas.Thing.required = 'id';

  const output = validateOpenApiDocument(doc).join('\n');

  assert.match(output, /properties\/count\/type: "int" is not a JSON Schema type/u);
  assert.match(output, /properties\/tags\/items: schema must be an object or boolean/u);
  assert.match(output, /properties\/kind\/enum: must be a non-empty array/u);
  assert.match(output, /Thing\/required: must be an array of property names/u);
});

test('reports a component name the spec does not allow', () => {
  const doc = makeDocument();
  doc.components.schemas['Bad Name'] = { type: 'string' };

  assert.match(validateOpenApiDocument(doc).join('\n'), /Bad Name: component names may only use/u);
});
