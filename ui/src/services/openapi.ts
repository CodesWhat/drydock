import { i18n } from '../boot/i18n';
import { readJsonResponse } from '../utils/api';

type HttpMethod = 'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace';

/** The subset of a JSON Schema (as OpenAPI 3.0/3.1 uses it) the explorer renders. */
interface OpenApiSchema {
  $ref?: string;
  type?: string | string[];
  format?: string;
  description?: string;
  enum?: unknown[];
  const?: unknown;
  nullable?: boolean;
  properties?: Record<string, OpenApiSchema>;
  required?: string[];
  items?: OpenApiSchema;
  additionalProperties?: boolean | OpenApiSchema;
  allOf?: OpenApiSchema[];
  oneOf?: OpenApiSchema[];
  anyOf?: OpenApiSchema[];
  example?: unknown;
  default?: unknown;
}

type OpenApiParameterLocation = 'path' | 'query' | 'header' | 'cookie';

interface OpenApiParameter {
  $ref?: string;
  name: string;
  in: OpenApiParameterLocation;
  required?: boolean;
  deprecated?: boolean;
  description?: string;
  schema?: OpenApiSchema;
}

/** A parameter, or a `$ref` to one under `components.parameters`. */
type OpenApiParameterOrRef = OpenApiParameter | { $ref: string };

interface OpenApiMediaType {
  schema?: OpenApiSchema;
}

interface OpenApiRequestBody {
  $ref?: string;
  description?: string;
  required?: boolean;
  content?: Record<string, OpenApiMediaType>;
}

interface OpenApiResponse {
  $ref?: string;
  description?: string;
  content?: Record<string, OpenApiMediaType>;
}

type OpenApiSecurityRequirement = Record<string, string[]>;

interface OpenApiOperation {
  tags?: string[];
  summary?: string;
  description?: string;
  operationId?: string;
  deprecated?: boolean;
  parameters?: OpenApiParameterOrRef[];
  requestBody?: OpenApiRequestBody;
  responses?: Record<string, OpenApiResponse>;
  security?: OpenApiSecurityRequirement[];
  /** Scope the operation is reachable at, annotated by the server. */
  'x-drydock-scope'?: string;
  /** Least role a person needs for the operation, annotated by the server. */
  'x-drydock-min-role'?: string;
}

type OpenApiPathItem = { parameters?: OpenApiParameterOrRef[] } & Partial<
  Record<HttpMethod, OpenApiOperation>
>;

interface OpenApiTag {
  name: string;
  description?: string;
}

interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  tags?: OpenApiTag[];
  security?: OpenApiSecurityRequirement[];
  paths: Record<string, OpenApiPathItem>;
  components?: {
    schemas?: Record<string, OpenApiSchema>;
    parameters?: Record<string, OpenApiParameter>;
    requestBodies?: Record<string, OpenApiRequestBody>;
    responses?: Record<string, OpenApiResponse>;
  };
}

/** What a try-it request returned, with the body already pretty-printed when it was JSON. */
interface TryItResult {
  status: number;
  statusText: string;
  ok: boolean;
  body: string;
  truncated: boolean;
}

const OPENAPI_PATH = '/api/v1/openapi.json';

/** A response body past this many characters is cut for display. */
const MAX_TRY_IT_BODY_CHARS = 200_000;

/** A try-it request that has not answered by now is abandoned, so a stream cannot hang the page. */
const TRY_IT_TIMEOUT_MS = 15_000;

/**
 * Fetch the OpenAPI document the backend serves.
 *
 * A body that parses but has no `paths` object is rejected here, so the view
 * never has to wonder whether it was handed a document or some other JSON.
 */
async function getOpenApiDocument(): Promise<OpenApiDocument> {
  const response = await fetch(OPENAPI_PATH, { credentials: 'include' });
  if (!response.ok) {
    throw new Error(i18n.global.t('apiExplorerView.errors.load', { status: response.status }));
  }
  const payload = await readJsonResponse<OpenApiDocument | null>(response, 'OpenAPI document');
  if (!payload?.paths || typeof payload.paths !== 'object') {
    throw new Error(i18n.global.t('apiExplorerView.errors.invalid'));
  }
  return payload;
}

function formatBody(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * Send one GET with the session's credentials and return what came back.
 *
 * The method is fixed here rather than taken as an argument: the explorer's
 * try-it is read-only by construction, so no caller can widen it. The URL must
 * be a same-origin path.
 */
async function sendTryItRequest(url: string): Promise<TryItResult> {
  if (!url.startsWith('/') || url.startsWith('//')) {
    throw new Error(i18n.global.t('apiExplorerView.errors.sameOriginOnly'));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRY_IT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = formatBody(await response.text());
    const truncated = text.length > MAX_TRY_IT_BODY_CHARS;
    return {
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      body: truncated ? text.slice(0, MAX_TRY_IT_BODY_CHARS) : text,
      truncated,
    };
  } finally {
    clearTimeout(timer);
  }
}

export type {
  HttpMethod,
  OpenApiDocument,
  OpenApiMediaType,
  OpenApiOperation,
  OpenApiParameter,
  OpenApiParameterLocation,
  OpenApiParameterOrRef,
  OpenApiPathItem,
  OpenApiRequestBody,
  OpenApiResponse,
  OpenApiSchema,
  OpenApiSecurityRequirement,
  OpenApiTag,
  TryItResult,
};
export { getOpenApiDocument, MAX_TRY_IT_BODY_CHARS, sendTryItRequest, TRY_IT_TIMEOUT_MS };
