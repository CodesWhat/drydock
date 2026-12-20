#!/usr/bin/env node

// Generates a typed client from the OpenAPI document and compiles a sample
// against it, so a schema the generator or the compiler cannot digest fails CI
// before a consumer finds it.
//
//   node scripts/api-client-check.mjs [--skip-build true]
//
// Steps: build the app, dump the document, validate it (every $ref resolves,
// the shape is OpenAPI 3.x), run openapi-typescript over it, then type-check
// scripts/api-client-sample against the generated types.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from './lib/parse-args.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const SCHEMA_NAME = /^[A-Za-z0-9._-]+$/u;
const PATH_PARAMETER = /\{([^{}]+)\}/gu;

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodePointerSegment(segment) {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // A malformed escape stays literal, and the lookup below reports it.
  }
  return decoded.replaceAll('~1', '/').replaceAll('~0', '~');
}

/**
 * Resolves a local `#/a/b` reference against the document. Returns
 * `{ found: false }` when any segment is missing.
 */
export function resolveLocalRef(doc, ref) {
  if (ref === '#') {
    return { found: true, value: doc };
  }
  let current = doc;
  for (const segment of ref.slice(2).split('/')) {
    const key = decodePointerSegment(segment);
    const container = Array.isArray(current) || isObject(current) ? current : undefined;
    if (container === undefined || !Object.hasOwn(container, key)) {
      return { found: false };
    }
    current = container[key];
  }
  return { found: true, value: current };
}

function checkRef(doc, ref, path, problems) {
  if (!ref.startsWith('#')) {
    problems.push(
      `${path}: $ref "${ref}" is not a local reference, the document must be self-contained`,
    );
    return;
  }
  if (ref !== '#' && !ref.startsWith('#/')) {
    problems.push(`${path}: $ref "${ref}" is not a JSON pointer`);
    return;
  }
  checkReferenceChain(doc, ref, path, problems);
}

function checkReferenceChain(doc, ref, path, problems) {
  const chain = [ref];
  let current = ref;
  for (;;) {
    const resolved = resolveLocalRef(doc, current);
    if (!resolved.found) {
      problems.push(
        `${path}: $ref "${chain.length === 1 ? ref : current}" does not resolve${
          chain.length === 1 ? '' : ` (reached through ${chain.join(' -> ')})`
        }`,
      );
      return;
    }
    // A $ref whose target is only another $ref is an alias. A loop of aliases
    // never reaches a schema, so no generator can emit a type for it. Recursion
    // through properties or items is fine and is not followed here.
    const next = isObject(resolved.value) ? resolved.value.$ref : undefined;
    if (typeof next !== 'string') {
      return;
    }
    if (chain.includes(next)) {
      problems.push(
        `${path}: $ref chain loops without reaching a schema: ${[...chain, next].join(' -> ')}`,
      );
      return;
    }
    chain.push(next);
    current = next;
  }
}

function walkRefs(doc, node, path, ancestors, problems) {
  if (!Array.isArray(node) && !isObject(node)) {
    return;
  }
  if (ancestors.has(node)) {
    return;
  }
  ancestors.add(node);
  if (Array.isArray(node)) {
    node.forEach((child, index) => {
      walkRefs(doc, child, `${path}/${index}`, ancestors, problems);
    });
  } else {
    for (const [key, child] of Object.entries(node)) {
      const childPath = `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (key === '$ref' && typeof child === 'string') {
        checkRef(doc, child, path, problems);
      } else {
        walkRefs(doc, child, childPath, ancestors, problems);
      }
    }
  }
  ancestors.delete(node);
}

function checkSchema(schema, path, problems, ancestors = new Set()) {
  if (typeof schema === 'boolean') {
    return;
  }
  if (!isObject(schema)) {
    problems.push(`${path}: schema must be an object or boolean`);
    return;
  }
  if (ancestors.has(schema)) {
    return;
  }
  ancestors.add(schema);

  if ('type' in schema) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    for (const type of types) {
      if (!SCHEMA_TYPES.has(type)) {
        problems.push(`${path}/type: "${String(type)}" is not a JSON Schema type`);
      }
    }
  }
  if ('required' in schema) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((entry) => typeof entry !== 'string')
    ) {
      problems.push(`${path}/required: must be an array of property names`);
    }
  }
  if ('enum' in schema && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    problems.push(`${path}/enum: must be a non-empty array`);
  }
  if ('properties' in schema) {
    if (isObject(schema.properties)) {
      for (const [name, child] of Object.entries(schema.properties)) {
        checkSchema(child, `${path}/properties/${name}`, problems, ancestors);
      }
    } else {
      problems.push(`${path}/properties: must be an object`);
    }
  }
  for (const keyword of ['items', 'additionalProperties', 'not']) {
    if (keyword in schema) {
      checkSchema(schema[keyword], `${path}/${keyword}`, problems, ancestors);
    }
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    if (keyword in schema) {
      if (Array.isArray(schema[keyword])) {
        schema[keyword].forEach((child, index) => {
          checkSchema(child, `${path}/${keyword}/${index}`, problems, ancestors);
        });
      } else {
        problems.push(`${path}/${keyword}: must be an array`);
      }
    }
  }
  ancestors.delete(schema);
}

function checkContent(content, path, problems) {
  if (content === undefined) {
    return;
  }
  if (!isObject(content)) {
    problems.push(`${path}/content: must be an object`);
    return;
  }
  for (const [mediaType, media] of Object.entries(content)) {
    if (isObject(media) && 'schema' in media) {
      checkSchema(media.schema, `${path}/content/${mediaType}/schema`, problems);
    }
  }
}

function resolveParameter(doc, parameter) {
  if (isObject(parameter) && typeof parameter.$ref === 'string' && parameter.$ref.startsWith('#')) {
    const resolved = resolveLocalRef(doc, parameter.$ref);
    return resolved.found ? resolved.value : undefined;
  }
  return parameter;
}

function pathParameterNames(doc, parameters) {
  const names = new Set();
  for (const entry of Array.isArray(parameters) ? parameters : []) {
    const parameter = resolveParameter(doc, entry);
    if (isObject(parameter) && parameter.in === 'path' && typeof parameter.name === 'string') {
      names.add(parameter.name);
    }
  }
  return names;
}

function checkResponses(operation, path, problems) {
  if (!isObject(operation.responses) || Object.keys(operation.responses).length === 0) {
    problems.push(`${path}/responses: an operation needs at least one response`);
  } else {
    for (const [status, response] of Object.entries(operation.responses)) {
      if (isObject(response)) {
        checkContent(response.content, `${path}/responses/${status}`, problems);
      }
    }
  }
}

function checkOperationId(operation, path, operationIds, problems) {
  if (operation.operationId !== undefined) {
    if (typeof operation.operationId !== 'string' || operation.operationId === '') {
      problems.push(`${path}/operationId: must be a non-empty string`);
    } else if (operationIds.has(operation.operationId)) {
      problems.push(
        `${path}/operationId: "${operation.operationId}" is already used by ${operationIds.get(operation.operationId)}`,
      );
    } else {
      operationIds.set(operation.operationId, path);
    }
  }
}

function checkOperation(
  { doc, operationIds, problems },
  pathKey,
  method,
  operation,
  itemParameters,
) {
  const path = `#/paths/${pathKey.replaceAll('~', '~0').replaceAll('/', '~1')}/${method}`;
  if (!isObject(operation)) {
    problems.push(`${path}: operation must be an object`);
    return;
  }
  checkResponses(operation, path, problems);
  checkOperationId(operation, path, operationIds, problems);
  if (isObject(operation.requestBody)) {
    checkContent(operation.requestBody.content, `${path}/requestBody`, problems);
  }
  for (const [index, entry] of (Array.isArray(operation.parameters)
    ? operation.parameters
    : []
  ).entries()) {
    const parameter = resolveParameter(doc, entry);
    if (isObject(parameter) && 'schema' in parameter) {
      checkSchema(parameter.schema, `${path}/parameters/${index}/schema`, problems);
    }
  }

  const declared = new Set([...itemParameters, ...pathParameterNames(doc, operation.parameters)]);
  const templated = new Set([...pathKey.matchAll(PATH_PARAMETER)].map((match) => match[1]));
  for (const name of templated) {
    if (!declared.has(name)) {
      problems.push(`${path}: path parameter {${name}} is not declared`);
    }
  }
  for (const name of pathParameterNames(doc, operation.parameters)) {
    if (!templated.has(name)) {
      problems.push(`${path}: path parameter "${name}" does not appear in ${pathKey}`);
    }
  }
}

/**
 * Checks that a parsed OpenAPI document is structurally 3.x and that every
 * `$ref` resolves. Returns a list of problems, empty when the document is sound.
 */
export function validateOpenApiDocument(doc) {
  const problems = [];
  if (!isObject(doc)) {
    return ['#: the document must be a JSON object'];
  }
  if (typeof doc.openapi !== 'string' || !/^3\.\d+\.\d+/u.test(doc.openapi)) {
    problems.push(`#/openapi: expected a 3.x version string, got ${JSON.stringify(doc.openapi)}`);
  }
  if (!isObject(doc.info)) {
    problems.push('#/info: required');
  } else {
    for (const field of ['title', 'version']) {
      if (typeof doc.info[field] !== 'string' || doc.info[field] === '') {
        problems.push(`#/info/${field}: required`);
      }
    }
  }

  walkRefs(doc, doc, '#', new Set(), problems);

  if (!isObject(doc.paths)) {
    problems.push('#/paths: required');
  } else {
    const operationIds = new Map();
    for (const [pathKey, item] of Object.entries(doc.paths)) {
      if (!pathKey.startsWith('/')) {
        problems.push(`#/paths/${pathKey}: a path must start with "/"`);
      }
      if (!isObject(item)) {
        problems.push(`#/paths/${pathKey}: path item must be an object`);
        continue;
      }
      const itemParameters = pathParameterNames(doc, item.parameters);
      for (const method of HTTP_METHODS) {
        if (method in item) {
          checkOperation(
            { doc, operationIds, problems },
            pathKey,
            method,
            item[method],
            itemParameters,
          );
        }
      }
    }
  }

  const components = isObject(doc.components) ? doc.components : {};
  if (isObject(components.schemas)) {
    for (const [name, schema] of Object.entries(components.schemas)) {
      if (!SCHEMA_NAME.test(name)) {
        problems.push(
          `#/components/schemas/${name}: component names may only use A-Z a-z 0-9 . _ -`,
        );
      }
      checkSchema(schema, `#/components/schemas/${name}`, problems);
    }
  }
  if (isObject(components.responses)) {
    for (const [name, response] of Object.entries(components.responses)) {
      if (isObject(response)) {
        checkContent(response.content, `#/components/responses/${name}`, problems);
      }
    }
  }

  return problems;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit', ...options });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

function generatorSpec() {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const version = manifest.devDependencies?.['openapi-typescript'];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) {
    throw new Error(
      'package.json must pin openapi-typescript to an exact version in devDependencies',
    );
  }
  // npx resolves the project's installed copy when it satisfies the pinned
  // version, so CI uses the lockfile install and a bare checkout still gets
  // the same version from the npm cache.
  return `openapi-typescript@${version}`;
}

function findTypescriptCompiler() {
  for (const candidate of [
    join(repoRoot, 'app', 'node_modules', 'typescript', 'bin', 'tsc'),
    join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
  ]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('No TypeScript compiler found. Run npm ci in app/ first.');
}

function fail(message) {
  console.error(`api-client-check: ${message}`);
  return 1;
}

async function main(argv) {
  const args = parseArgs(argv);
  // scripts/api-client-sample imports the generated types from this directory.
  const outDir = join(repoRoot, '.api-client');
  const documentPath = join(outDir, 'openapi.json');
  const schemaPath = join(outDir, 'schema.d.ts');

  if (args['skip-build'] !== 'true') {
    console.log('api-client-check: building the app');
    if (run('npm', ['--prefix', join(repoRoot, 'app'), 'run', 'build']) !== 0) {
      return fail('the app build failed');
    }
  }

  console.log('api-client-check: writing the OpenAPI document');
  const modulePath = join(repoRoot, 'app', 'dist', 'api', 'openapi', 'index.js');
  if (!existsSync(modulePath)) {
    return fail(`${modulePath} is missing, build the app first`);
  }
  const { openApiDocument } = await import(pathToFileURL(modulePath).href);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(documentPath, `${JSON.stringify(openApiDocument, null, 2)}\n`);

  console.log('api-client-check: validating the document');
  const problems = validateOpenApiDocument(JSON.parse(readFileSync(documentPath, 'utf8')));
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`  ${problem}`);
    }
    return fail(`${problems.length} problem(s) in the OpenAPI document`);
  }

  console.log('api-client-check: generating the client types');
  if (run('npx', ['--yes', generatorSpec(), documentPath, '-o', schemaPath]) !== 0) {
    return fail('openapi-typescript could not generate types from the document');
  }

  console.log('api-client-check: type-checking the sample against the generated types');
  const tsc = findTypescriptCompiler();
  const sampleProject = join(repoRoot, 'scripts', 'api-client-sample', 'tsconfig.json');
  if (run(process.execPath, [tsc, '-p', sampleProject]) !== 0) {
    return fail('the sample does not type-check against the generated client');
  }

  console.log('api-client-check: ok');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = fail(error instanceof Error ? error.message : String(error));
  }
}
