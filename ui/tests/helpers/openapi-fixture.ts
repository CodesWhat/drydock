import type { OpenApiDocument } from '@/services/openapi';

const errorBody = {
  'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } },
};

/** A small OpenAPI document that exercises every shape the explorer renders. */
export function makeOpenApiFixture(): OpenApiDocument {
  return {
    openapi: '3.1.0',
    info: { title: 'Drydock API', version: '1.10.0' },
    tags: [
      { name: 'System', description: 'Health and metadata' },
      { name: 'Containers' },
      { name: 'Realtime' },
      { name: 'Unused' },
    ],
    security: [{ sessionAuth: [] }],
    components: {
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            error: { type: 'string' },
            code: {
              type: 'string',
              description: 'Machine-readable error code.',
              enum: ['bad-request', 'not-found', 'rate-limited'],
            },
          },
          required: ['error'],
        },
        AppInfo: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            version: { type: 'string' },
          },
          required: ['name'],
        },
        Comment: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            replies: { type: 'array', items: { $ref: '#/components/schemas/Comment' } },
          },
        },
      },
      parameters: {
        ContainerId: {
          name: 'id',
          in: 'path',
          required: true,
          description: 'Container identifier',
          schema: { type: 'string' },
        },
      },
    },
    paths: {
      '/api/v1/app': {
        get: {
          tags: ['System'],
          summary: 'Get application information',
          description: 'Returns the build.\n\n  Indented <b>not html</b> line.',
          operationId: 'getAppInfo',
          security: [{ apiKeyBearerAuth: [] }, { sessionAuth: [] }],
          'x-drydock-scope': 'read',
          'x-drydock-min-role': 'viewer',
          responses: {
            '401': { description: 'Authentication required', content: errorBody },
            '200': {
              description: 'Application metadata',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/AppInfo' } } },
            },
          },
        },
      },
      '/api/v1/containers': {
        get: {
          tags: ['Containers'],
          summary: 'List containers',
          operationId: 'getContainers',
          parameters: [
            {
              name: 'status',
              in: 'query',
              description: 'Filter by status',
              schema: { type: 'string', enum: ['running', 'exited'] },
            },
            { name: 'limit', in: 'query', required: true, schema: { type: 'integer' } },
          ],
          responses: { '200': { description: 'OK' } },
        },
        post: {
          tags: ['Containers'],
          summary: 'Create a container',
          operationId: 'createContainer',
          security: [{ apiKeyBearerAuth: [] }],
          requestBody: {
            required: true,
            description: 'The container to create',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', example: 'web' },
                    count: { type: 'integer' },
                  },
                  required: ['name'],
                },
              },
            },
          },
          responses: {
            '201': { description: 'Created' },
            '400': { description: 'Bad', content: errorBody },
          },
        },
      },
      '/api/v1/containers/{id}': {
        parameters: [{ $ref: '#/components/parameters/ContainerId' }],
        get: {
          tags: ['Containers'],
          summary: 'Get a container',
          operationId: 'getContainer',
          parameters: [
            { name: 'include', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
            { name: 'X-Trace', in: 'header', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'OK' } },
        },
        delete: {
          tags: ['Containers'],
          summary: 'Delete a container',
          operationId: 'deleteContainer',
          deprecated: true,
          security: [{ apiKeyBearerAuth: [] }],
          responses: { '204': { description: 'Deleted' } },
        },
      },
      '/api/v1/events': {
        get: {
          tags: ['Realtime'],
          summary: 'Stream events',
          operationId: 'streamEvents',
          responses: {
            '200': {
              description: 'Event stream',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/api/v1/webhook/watch': {
        post: {
          tags: ['System', 'Containers'],
          summary: 'Trigger a watch',
          operationId: 'webhookWatchAll',
          security: [{ webhookBearerAuth: [] }],
          responses: { '200': { description: 'OK' } },
        },
      },
      '/api/v1/comments': {
        get: {
          summary: 'List comments',
          operationId: 'listComments',
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Comment' } },
              },
            },
          },
        },
      },
    },
  };
}
