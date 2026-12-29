import type {
  HttpMethod,
  OpenApiDocument,
  OpenApiMediaType,
  OpenApiOperation,
  OpenApiParameter,
  OpenApiParameterLocation,
  OpenApiParameterOrRef,
  OpenApiSchema,
} from '../services/openapi';

/** Methods in the order a reader expects them, and the only keys of a path item that are operations. */
const METHOD_ORDER: HttpMethod[] = [
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
  'trace',
];

/** The tag of an operation that declares none. The view supplies its label. */
const UNTAGGED = '';

const API_KEY_SCHEME = 'apiKeyBearerAuth';
const EVENT_STREAM_CONTENT_TYPE = 'text/event-stream';
const PATH_PLACEHOLDER = /\{([^}]+)\}/g;

interface ApiParameter {
  /** `<in>:<name>`, unique within an operation. */
  key: string;
  name: string;
  in: OpenApiParameterLocation;
  required: boolean;
  deprecated: boolean;
  description?: string;
  type: string;
  enumValues?: string[];
}

interface ApiRequestBody {
  contentType: string;
  description?: string;
  required: boolean;
  schema?: OpenApiSchema;
}

interface ApiResponseEntry {
  status: string;
  description: string;
  contentType?: string;
  schema?: OpenApiSchema;
}

interface ApiOperation {
  /** `<METHOD> <path>`, unique within a document. */
  key: string;
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  tags: string[];
  deprecated: boolean;
  scope?: string;
  minRole?: string;
  parameters: ApiParameter[];
  requestBody?: ApiRequestBody;
  responses: ApiResponseEntry[];
  raw: OpenApiOperation;
}

interface OperationGroup {
  tag: string;
  description?: string;
  operations: ApiOperation[];
}

interface SchemaTreeNode {
  /** Property name, `items`, `additionalProperties` or `#n` for a oneOf/anyOf variant. */
  key: string;
  label: string;
  format?: string;
  required: boolean;
  description?: string;
  enumValues?: string[];
  /** Name of the component this node was resolved from, when it came from a `$ref`. */
  refName?: string;
  /** A `$ref` back to a schema already being expanded above this node. Left unexpanded. */
  circular: boolean;
  /** A `$ref` that points at nothing in the document. */
  unresolved: boolean;
  children: SchemaTreeNode[];
}

/**
 * Follow a local JSON pointer (`#/components/schemas/Foo`) into the document.
 * Anything that is not a local pointer, or does not lead to an object, is
 * `undefined`.
 */
function resolveRef<T>(doc: OpenApiDocument, ref: string): T | undefined {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  let current: unknown = doc;
  for (const segment of ref.slice(2).split('/')) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!Object.hasOwn(current, key)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'object' && current !== null ? (current as T) : undefined;
}

/**
 * Resolve a node that may be a `$ref`, following a chain of them. A chain that
 * loops back on itself resolves to `undefined` rather than spinning.
 */
function dereference<T extends { $ref?: string }>(
  doc: OpenApiDocument,
  node: T | undefined,
): T | undefined {
  const seen = new Set<string>();
  let current = node;
  while (current?.$ref !== undefined) {
    if (seen.has(current.$ref)) {
      return undefined;
    }
    seen.add(current.$ref);
    current = resolveRef<T>(doc, current.$ref);
  }
  return current;
}

function refLabel(ref: string): string {
  return ref.slice(ref.lastIndexOf('/') + 1);
}

function inferType(schema: OpenApiSchema): string {
  if (schema.properties || schema.allOf) {
    return 'object';
  }
  if (schema.items) {
    return 'array';
  }
  if (schema.oneOf) {
    return 'oneOf';
  }
  return schema.anyOf ? 'anyOf' : 'any';
}

function typeLabel(schema: OpenApiSchema): string {
  const declared = Array.isArray(schema.type) ? schema.type.join(' | ') : schema.type;
  const base = declared ?? inferType(schema);
  return schema.nullable && !base.includes('null') ? `${base} | null` : base;
}

function describeType(doc: OpenApiDocument, schema: OpenApiSchema | undefined): string {
  const resolved = dereference(doc, schema) ?? {};
  const items = resolved.items ? dereference(doc, resolved.items) : undefined;
  return items ? `array<${typeLabel(items)}>` : typeLabel(resolved);
}

function enumValuesOf(schema: OpenApiSchema): string[] | undefined {
  if (schema.const !== undefined) {
    return [String(schema.const)];
  }
  return schema.enum?.map(String);
}

function pickContent(
  content: Record<string, OpenApiMediaType> | undefined,
): { contentType: string; schema?: OpenApiSchema } | undefined {
  const entries = Object.entries(content ?? {});
  const entry = entries.find(([contentType]) => /json/i.test(contentType)) ?? entries[0];
  return entry ? { contentType: entry[0], schema: entry[1].schema } : undefined;
}

function toParameter(doc: OpenApiDocument, parameter: OpenApiParameter): ApiParameter {
  const resolved = dereference(doc, parameter.schema);
  return {
    key: `${parameter.in}:${parameter.name}`,
    name: parameter.name,
    in: parameter.in,
    required: parameter.required === true,
    deprecated: parameter.deprecated === true,
    description: parameter.description,
    type: describeType(doc, parameter.schema),
    enumValues: resolved ? enumValuesOf(resolved) : undefined,
  };
}

function toOperation(
  doc: OpenApiDocument,
  method: HttpMethod,
  path: string,
  operation: OpenApiOperation,
  pathParameters: OpenApiParameterOrRef[],
): ApiOperation {
  // An operation-level parameter replaces a path-level one with the same name and location.
  const merged = new Map<string, ApiParameter>();
  for (const raw of [...pathParameters, ...(operation.parameters ?? [])]) {
    const resolved = dereference(doc, raw as OpenApiParameter);
    if (resolved) {
      const parameter = toParameter(doc, resolved);
      merged.set(parameter.key, parameter);
    }
  }

  const body = dereference(doc, operation.requestBody);
  const bodyContent = pickContent(body?.content);

  const responses = Object.entries(operation.responses ?? {})
    .map(([status, raw]) => {
      const response = dereference(doc, raw);
      const content = pickContent(response?.content);
      return {
        status,
        description: response?.description ?? '',
        contentType: content?.contentType,
        schema: content?.schema,
      };
    })
    .sort((a, b) => a.status.localeCompare(b.status));

  const upper = method.toUpperCase();
  return {
    key: `${upper} ${path}`,
    method: upper,
    path,
    operationId: operation.operationId,
    summary: operation.summary,
    description: operation.description,
    tags: operation.tags ?? [],
    deprecated: operation.deprecated === true,
    scope: operation['x-drydock-scope'],
    minRole: operation['x-drydock-min-role'],
    parameters: [...merged.values()],
    requestBody: bodyContent
      ? {
          contentType: bodyContent.contentType,
          description: body?.description,
          required: body?.required === true,
          schema: bodyContent.schema,
        }
      : undefined,
    responses,
    raw: operation,
  };
}

/** Every operation in the document, in path order, then method order. */
function listOperations(doc: OpenApiDocument): ApiOperation[] {
  const operations: ApiOperation[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHOD_ORDER) {
      const operation = item[method];
      if (operation) {
        operations.push(toOperation(doc, method, path, operation, item.parameters ?? []));
      }
    }
  }
  return operations;
}

/**
 * Group operations by tag: the document's declared tags first, in its order,
 * then any tag it only uses, then the untagged ones. An operation with several
 * tags appears under each. A group with no operations is dropped, so a search
 * leaves only the groups it matched.
 */
function groupOperations(doc: OpenApiDocument, operations: ApiOperation[]): OperationGroup[] {
  const groups = new Map<string, OperationGroup>();
  for (const tag of doc.tags ?? []) {
    groups.set(tag.name, { tag: tag.name, description: tag.description, operations: [] });
  }
  for (const operation of operations) {
    for (const tag of operation.tags.length > 0 ? operation.tags : [UNTAGGED]) {
      let group = groups.get(tag);
      if (!group) {
        group = { tag, operations: [] };
        groups.set(tag, group);
      }
      group.operations.push(operation);
    }
  }
  return [...groups.values()]
    .filter((group) => group.operations.length > 0)
    .sort((a, b) => Number(a.tag === UNTAGGED) - Number(b.tag === UNTAGGED));
}

/** Case-insensitive match on path, summary or operationId. An empty query keeps everything. */
function filterOperations(operations: ApiOperation[], query: string): ApiOperation[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return operations;
  }
  return operations.filter((operation) =>
    [operation.path, operation.summary, operation.operationId].some((field) =>
      field?.toLowerCase().includes(needle),
    ),
  );
}

function buildNode(
  doc: OpenApiDocument,
  key: string,
  schema: OpenApiSchema,
  required: boolean,
  stack: string[],
): SchemaTreeNode {
  if (schema.$ref !== undefined) {
    const ref = schema.$ref;
    const refName = refLabel(ref);
    const base = { key, label: refName, required, refName, children: [] };
    if (stack.includes(ref)) {
      return { ...base, circular: true, unresolved: false };
    }
    const target = resolveRef<OpenApiSchema>(doc, ref);
    if (!target) {
      return { ...base, circular: false, unresolved: true };
    }
    return { ...buildNode(doc, key, target, required, [...stack, ref]), refName };
  }

  const children: SchemaTreeNode[] = [];
  for (const member of schema.allOf ?? []) {
    children.push(...buildNode(doc, '', member, false, stack).children);
  }
  const requiredKeys = new Set(schema.required ?? []);
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    children.push(buildNode(doc, name, property, requiredKeys.has(name), stack));
  }
  if (schema.items) {
    children.push(buildNode(doc, 'items', schema.items, false, stack));
  }
  if (typeof schema.additionalProperties === 'object') {
    children.push(
      buildNode(doc, 'additionalProperties', schema.additionalProperties, false, stack),
    );
  }
  const variants = [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])];
  for (const [index, variant] of variants.entries()) {
    children.push(buildNode(doc, `#${index + 1}`, variant, false, stack));
  }

  return {
    key,
    label: typeLabel(schema),
    format: schema.format,
    required,
    description: schema.description,
    enumValues: enumValuesOf(schema),
    circular: false,
    unresolved: false,
    children,
  };
}

/**
 * Expand a schema into a tree, resolving `$ref` within the document.
 *
 * A `$ref` to a schema that is already being expanded above it (a comment that
 * contains comments) becomes a `circular` leaf instead of recursing, so a
 * self-referential schema terminates. A `$ref` the document cannot resolve is
 * an `unresolved` leaf.
 */
function buildSchemaTree(doc: OpenApiDocument, schema: OpenApiSchema, key = ''): SchemaTreeNode {
  return buildNode(doc, key, schema, false, []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function primitiveExample(type: string | undefined): unknown {
  if (type === 'integer' || type === 'number') {
    return 0;
  }
  if (type === 'boolean') {
    return false;
  }
  return type === 'string' ? 'string' : null;
}

/**
 * A plausible value for a schema: its own example, default or first enum
 * value when it has one, otherwise a placeholder of the right shape. Cycles
 * resolve to `null`.
 */
function buildExample(doc: OpenApiDocument, schema: OpenApiSchema, stack: string[] = []): unknown {
  if (schema.$ref !== undefined) {
    const target = resolveRef<OpenApiSchema>(doc, schema.$ref);
    if (!target || stack.includes(schema.$ref)) {
      return null;
    }
    return buildExample(doc, target, [...stack, schema.$ref]);
  }
  if (schema.example !== undefined) {
    return schema.example;
  }
  if (schema.default !== undefined) {
    return schema.default;
  }
  if (schema.const !== undefined) {
    return schema.const;
  }
  if (schema.enum && schema.enum.length > 0) {
    return schema.enum[0];
  }
  const variant = schema.oneOf?.[0] ?? schema.anyOf?.[0];
  if (variant) {
    return buildExample(doc, variant, stack);
  }
  if (schema.allOf) {
    const parts = schema.allOf.map((member) => buildExample(doc, member, stack));
    return Object.assign({}, ...parts.filter(isRecord), buildPropertiesExample(doc, schema, stack));
  }
  return buildTypedExample(doc, schema, stack);
}

function buildTypedExample(doc: OpenApiDocument, schema: OpenApiSchema, stack: string[]): unknown {
  const declared = Array.isArray(schema.type)
    ? schema.type.find((type) => type !== 'null')
    : schema.type;
  if (declared === 'object' || (declared === undefined && schema.properties)) {
    return buildPropertiesExample(doc, schema, stack);
  }
  if (declared === 'array') {
    return schema.items ? [buildExample(doc, schema.items, stack)] : [];
  }
  return primitiveExample(declared);
}

function buildPropertiesExample(
  doc: OpenApiDocument,
  schema: OpenApiSchema,
  stack: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema.properties ?? {}).map(([name, property]) => [
      name,
      buildExample(doc, property, stack),
    ]),
  );
}

type BadgeTone = 'success' | 'danger' | 'warning' | 'info' | 'neutral';

const METHOD_TONES: Record<string, BadgeTone> = {
  GET: 'info',
  POST: 'success',
  PUT: 'warning',
  PATCH: 'warning',
  DELETE: 'danger',
};

const STATUS_TONES: Record<string, BadgeTone> = {
  '2': 'success',
  '3': 'info',
  '4': 'warning',
  '5': 'danger',
};

function methodTone(method: string): BadgeTone {
  return METHOD_TONES[method] ?? 'neutral';
}

/** Tone for an HTTP status (`200`) or an OpenAPI status key (`2XX`, `default`). */
function statusTone(status: string | number): BadgeTone {
  return STATUS_TONES[String(status).charAt(0)] ?? 'neutral';
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** An operation accepts an API key when its effective security lists the key scheme. */
function acceptsApiKey(doc: OpenApiDocument, operation: ApiOperation): boolean {
  return (operation.raw.security ?? doc.security ?? []).some((requirement) =>
    Object.hasOwn(requirement, API_KEY_SCHEME),
  );
}

/**
 * A curl command for the operation against `origin` (the origin plus any base
 * path the UI is served under). Path parameters and required query parameters
 * are `<placeholders>`, and the key is a placeholder for the operator to fill
 * in, never a real credential.
 */
function buildCurl(doc: OpenApiDocument, operation: ApiOperation, origin: string): string {
  const path = operation.path.replace(PATH_PLACEHOLDER, (_match, name: string) => `<${name}>`);
  const query = operation.parameters
    .filter((parameter) => parameter.in === 'query' && parameter.required)
    .map((parameter) => `${parameter.name}=<${parameter.name}>`);
  const url = `${origin}${path}${query.length > 0 ? `?${query.join('&')}` : ''}`;

  const parts = [
    operation.method === 'GET'
      ? `curl ${shellQuote(url)}`
      : `curl -X ${operation.method} ${shellQuote(url)}`,
  ];
  if (acceptsApiKey(doc, operation)) {
    parts.push(`-H ${shellQuote('Authorization: Bearer ddk_<your-api-key>')}`);
  }
  for (const parameter of operation.parameters) {
    if (parameter.in === 'header' && parameter.required) {
      parts.push(`-H ${shellQuote(`${parameter.name}: <${parameter.name}>`)}`);
    }
  }
  if (operation.requestBody) {
    parts.push(`-H ${shellQuote(`Content-Type: ${operation.requestBody.contentType}`)}`);
    if (/json/i.test(operation.requestBody.contentType)) {
      const { schema } = operation.requestBody;
      parts.push(`-d ${shellQuote(JSON.stringify(schema ? buildExample(doc, schema) : {}))}`);
    }
  }
  return parts.join(' \\\n  ');
}

/**
 * Try-it is offered for GET only, and not for an operation that answers with an
 * event stream, which would never finish.
 */
function canTryIt(operation: ApiOperation): boolean {
  return (
    operation.method === 'GET' &&
    !operation.responses.some((response) => response.contentType === EVENT_STREAM_CONTENT_TYPE)
  );
}

/** Parameters try-it asks for: path and query. Header and cookie parameters are not sent. */
function tryItParameters(operation: ApiOperation): ApiParameter[] {
  return operation.parameters.filter(
    (parameter) => parameter.in === 'path' || parameter.in === 'query',
  );
}

function missingRequiredParameters(
  operation: ApiOperation,
  values: Record<string, string>,
): ApiParameter[] {
  return tryItParameters(operation).filter(
    (parameter) => parameter.required && !(values[parameter.key] ?? '').trim(),
  );
}

/**
 * The same-origin path and query for a try-it request, or `null` when the
 * operation is not eligible. `values` is keyed by `ApiParameter.key`.
 */
function buildTryItUrl(operation: ApiOperation, values: Record<string, string>): string | null {
  if (!canTryIt(operation)) {
    return null;
  }
  const path = operation.path.replace(PATH_PLACEHOLDER, (_match, name: string) =>
    encodeURIComponent((values[`path:${name}`] ?? '').trim()),
  );
  const query = new URLSearchParams();
  for (const parameter of operation.parameters) {
    const value = (values[parameter.key] ?? '').trim();
    if (parameter.in === 'query' && value) {
      query.append(parameter.name, value);
    }
  }
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

export type { ApiOperation, SchemaTreeNode };
export {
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
};
