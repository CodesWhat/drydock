import { errorResponse, jsonResponse, noContentResponse } from '../common.js';

const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const integer = { type: 'integer' } as const;
const nullableString = { type: ['string', 'null'] } as const;
const strings = { type: 'array', items: string } as const;

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
});
const list = (items: unknown) => ({ type: 'array', items });
const nullable = (schema: { type: string } & Record<string, unknown>) => ({
  ...schema,
  type: [schema.type, 'null'],
});

const allowed = object({ allowed: boolean, reason: nullableString });
const capability = object({ supported: boolean, reason: nullableString });
const lineRange = object({ start: integer, end: integer });
const status = {
  type: 'string',
  enum: ['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted'],
};

const file = object({ path: string, content: string }, ['path', 'content']);
const push = object({
  id: string,
  buildId: string,
  registryId: string,
  destination: string,
  status,
  digest: nullableString,
  error: nullableString,
  actor: string,
  startedAt: string,
  finishedAt: nullableString,
});
const step = object({
  id: string,
  name: string,
  state: { type: 'string', enum: ['pending', 'running', 'done', 'cached', 'failed'] },
  startedAt: nullableString,
  finishedAt: nullableString,
  error: nullableString,
  lines: nullable(lineRange),
  warnings: list(
    object({ message: string, detail: strings, url: nullableString, lines: nullable(lineRange) }),
  ),
});
const base = object({
  reference: string,
  digest: nullableString,
  current: nullableString,
  changed: { type: ['boolean', 'null'] },
  checkedAt: nullableString,
});

const build = object({
  id: string,
  hostId: string,
  hostName: string,
  builder: { type: 'string', enum: ['buildkit', 'classic'] },
  sourceType: { type: 'string', enum: ['dockerfile', 'git'] },
  dockerfile: nullableString,
  files: list(file),
  gitUrl: nullableString,
  gitRef: nullableString,
  gitSubdirectory: nullableString,
  dockerfilePath: nullableString,
  gitCommit: nullableString,
  tag: string,
  target: nullableString,
  noCache: boolean,
  pull: boolean,
  argNames: strings,
  rememberArgs: boolean,
  secretNames: strings,
  gitAuth: boolean,
  parentId: nullableString,
  replaceImageId: nullableString,
  status,
  error: nullableString,
  errorLines: nullable(lineRange),
  imageId: nullableString,
  imageSize: { type: ['integer', 'null'] },
  tagState: { type: ['string', 'null'], enum: ['tagged', 'conflict', null] },
  tagCurrentImageId: nullableString,
  steps: list(step),
  bases: list(base),
  actor: string,
  startedAt: string,
  finishedAt: nullableString,
  logTruncated: boolean,
  pushes: list(push),
  actions: object({
    cancel: allowed,
    push: allowed,
    tag: allowed,
    delete: allowed,
    rebuild: allowed,
    recreate: allowed,
  }),
  cursor: integer,
  oldestSeq: integer,
});

const summary = object({
  id: string,
  hostId: string,
  hostName: string,
  sourceType: string,
  gitUrl: nullableString,
  tag: string,
  status,
  tagState: nullableString,
  imageId: nullableString,
  parentId: nullableString,
  actor: string,
  startedAt: string,
  finishedAt: nullableString,
  baseChanged: boolean,
  lastPush: nullable(push),
});

const logLine = object({
  seq: integer,
  at: string,
  step: nullableString,
  stream: { type: 'string', enum: ['stdout', 'stderr', 'system'] },
  text: string,
  omitted: integer,
});

const replace = object({ imageId: string }, ['imageId']);
const secrets = list(object({ id: string, value: string }, ['id', 'value']));
const gitAuth = object({ username: string, password: string }, ['password']);

const createRequest = object(
  {
    hostId: string,
    source: {
      oneOf: [
        object(
          {
            type: { type: 'string', enum: ['dockerfile'] },
            dockerfile: string,
            files: list(file),
          },
          ['type', 'dockerfile'],
        ),
        object(
          {
            type: { type: 'string', enum: ['git'] },
            url: string,
            ref: string,
            subdirectory: string,
            dockerfilePath: string,
          },
          ['type', 'url'],
        ),
      ],
    },
    tag: string,
    buildArgs: { type: 'object', additionalProperties: string },
    target: string,
    noCache: boolean,
    pull: boolean,
    replace,
    rememberArgs: boolean,
    secrets,
    gitAuth,
  },
  ['hostId', 'source', 'tag'],
);

const body = (schema: unknown, required = true) => ({
  required,
  content: { 'application/json': { schema } },
});
const data = (schema: unknown) => object({ data: schema }, ['data']);

const idParam = {
  name: 'id',
  in: 'path',
  required: true,
  description: 'Build identifier',
  schema: string,
};

const SESSION_NOTE = 'Needs a signed-in admin session.';

const refusals = {
  401: errorResponse('Authentication required'),
  403: errorResponse('Not a signed-in admin session, or image builds are disabled'),
};

const operation = (summaryText: string, description: string, rest: Record<string, unknown>) => ({
  tags: ['Builds'],
  summary: summaryText,
  description: `${description} ${SESSION_NOTE}`,
  ...rest,
});

const byId = (summaryText: string, description: string, responses: Record<number, unknown>) =>
  operation(summaryText, description, {
    parameters: [idParam],
    responses: { ...responses, ...refusals, 404: errorResponse('Build not found') },
  });

const recreateResult = object(
  { containerId: string, name: string, operationId: string, error: string },
  ['containerId', 'name'],
);

export const buildPaths = {
  '/api/v1/builds/capabilities': {
    get: operation(
      'Read what each host can build',
      'Whether image builds are enabled, what each host supports and which registries take a push.',
      {
        responses: {
          200: jsonResponse(
            'Capabilities',
            object({
              enabled: boolean,
              reason: nullableString,
              hosts: list(
                object({
                  id: string,
                  name: string,
                  agent: nullableString,
                  supported: boolean,
                  reason: nullableString,
                  builder: nullableString,
                  inline: capability,
                  git: capability,
                  privateBases: capability,
                  secrets: capability,
                  cancel: capability,
                  push: capability,
                }),
              ),
              registries: list(object({ id: string, name: string, host: string })),
            }),
          ),
          ...refusals,
        },
      },
    ),
  },
  '/api/v1/builds': {
    get: operation('List builds', 'Build history, newest first.', {
      parameters: [
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } },
        { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 } },
      ],
      responses: {
        200: jsonResponse(
          'Builds',
          object({ data: list(summary), total: integer, hasMore: boolean }),
        ),
        ...refusals,
      },
    }),
    post: operation(
      'Start a build',
      'Builds an image from an inline Dockerfile or an https Git repository. Build arguments are not secret: Docker records them in the image history. Use secrets for credentials.',
      {
        requestBody: body(createRequest),
        responses: {
          202: jsonResponse('Build accepted', data(build)),
          400: errorResponse('Invalid request'),
          ...refusals,
          404: errorResponse('Host not found'),
          409: errorResponse('The tag names another image, or the host is busy'),
          422: errorResponse('The host cannot do what the build asks for'),
          503: errorResponse('Docker on the host did not answer'),
        },
      },
    ),
  },
  '/api/v1/builds/{id}': {
    get: byId('Read a build', 'One build with its steps, pushes and allowed actions.', {
      200: jsonResponse('Build', data(build)),
    }),
    delete: byId('Remove a build record', 'Removes history only, never an image.', {
      204: noContentResponse,
      409: errorResponse('The build is running'),
    }),
  },
  '/api/v1/builds/{id}/log': {
    get: byId('Read the kept log', 'The log lines Drydock kept.', {
      200: jsonResponse('Log', object({ data: list(logLine), truncated: boolean })),
    }),
  },
  '/api/v1/builds/{id}/log.txt': {
    get: byId('Download the kept log', 'The kept log as plain text.', {
      200: { description: 'Log file', content: { 'text/plain': { schema: string } } },
    }),
  },
  '/api/v1/builds/{id}/log/stream': {
    get: operation(
      'Follow a build',
      'Server-sent events: log, step, status, reset, gap, dd:heartbeat and end. Event ids are the build sequence; Last-Event-ID or cursor resumes after it.',
      {
        parameters: [
          idParam,
          { name: 'cursor', in: 'query', schema: { type: 'integer', minimum: 0 } },
          { name: 'Last-Event-ID', in: 'header', schema: string },
        ],
        responses: {
          200: {
            description: 'Event stream',
            content: { 'text/event-stream': { schema: string } },
          },
          ...refusals,
          404: errorResponse('Build not found'),
          429: errorResponse('Too many build logs are open'),
        },
      },
    ),
  },
  '/api/v1/builds/{id}/cancel': {
    post: byId('Cancel a build or push', 'Stops what is running for this build.', {
      202: jsonResponse('Cancel requested', data(build)),
      409: errorResponse('Nothing that can be cancelled is running'),
    }),
  },
  '/api/v1/builds/{id}/push': {
    post: {
      ...byId('Push the built image', 'Tags the built image for a registry and pushes it.', {
        202: jsonResponse('Push accepted', data(push)),
        400: errorResponse('Invalid request or destination'),
        409: errorResponse('No image to push, the name is taken, or the host is busy'),
        422: errorResponse('The registry has no login, or the host cannot push'),
      }),
      requestBody: body(
        object({ registryId: string, repository: string, tag: string, replace }, [
          'registryId',
          'repository',
          'tag',
        ]),
      ),
    },
  },
  '/api/v1/builds/{id}/recreate': {
    post: {
      ...byId(
        'Recreate containers from the built image',
        'Recreates the selected native Docker containers from the confirmed local image. The request names the image ID, never a reference. The whole selection is checked against the build first, and one failure there refuses the request. After that, each container is accepted or rejected on its own.',
        {
          202: jsonResponse('One result per container', data(list(recreateResult))),
          400: errorResponse('Invalid request'),
          409: errorResponse('The selection no longer matches the build, or nothing was accepted'),
          422: errorResponse('A selected container cannot be recreated from a build'),
        },
      ),
      requestBody: body(
        object(
          {
            imageId: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
            containers: {
              type: 'array',
              items: { type: 'string', pattern: '^[a-f0-9]{64}$' },
              minItems: 1,
              maxItems: 100,
              uniqueItems: true,
            },
          },
          ['imageId', 'containers'],
        ),
      ),
    },
  },
  '/api/v1/builds/{id}/tag': {
    post: {
      ...byId('Finish a tag conflict', 'Moves the tag to the built image.', {
        200: jsonResponse('Build', data(build)),
        400: errorResponse('Invalid request'),
        409: errorResponse('No tag is waiting, the tag moved again or the image is gone'),
      }),
      requestBody: body(object({ replace }), false),
    },
  },
  '/api/v1/builds/{id}/rebuild': {
    post: {
      ...byId(
        'Build again from the stored source',
        'Starts a new build linked to this one. Values that were not stored are asked for again.',
        {
          202: jsonResponse('Build accepted', data(build)),
          400: errorResponse('Invalid request'),
          409: errorResponse('The tag names another image, or the host is busy'),
          422: errorResponse('Argument values, secrets or the Git login are needed'),
        },
      ),
      requestBody: body(
        object({
          argValues: { type: 'object', additionalProperties: string },
          secrets,
          gitAuth,
          pull: boolean,
          replace,
        }),
        false,
      ),
    },
  },
};
