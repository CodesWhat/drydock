import { HttpResponse, http } from 'msw';
import type { OpenApiDocument, OpenApiSchema } from '@/services/openapi';
import { containers } from '../data/containers';

const containerSchema: OpenApiSchema = {
  type: 'object',
  properties: { id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' } },
};

const demoApi: OpenApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Drydock Demo API',
    version: '1',
    description: 'Try these read-only endpoints against sample data.',
  },
  paths: {
    '/api/v1/containers': {
      get: {
        tags: ['Containers'],
        summary: 'List watched containers',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', example: 5 } },
          { name: 'offset', in: 'query', schema: { type: 'integer' } },
        ],
        responses: {
          200: {
            description: 'Container list',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { data: { type: 'array', items: containerSchema } },
                },
              },
            },
          },
        },
      },
    },
    '/api/v1/containers/{id}': {
      get: {
        tags: ['Containers'],
        summary: 'Get a watched container',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: containers[0]?.id },
          },
        ],
        responses: {
          200: {
            description: 'Container details',
            content: { 'application/json': { schema: containerSchema } },
          },
          404: { description: 'Container does not exist' },
        },
      },
    },
    '/api/v1/app': {
      get: {
        tags: ['App'],
        summary: 'Get Drydock version and information',
        responses: { 200: { description: 'Application information' } },
      },
    },
  },
};

export const appHandlers = [
  http.get('/api/v1/openapi.json', () => HttpResponse.json(demoApi)),
  http.get('/api/v1/app', () =>
    HttpResponse.json({
      name: 'Drydock',
      version: '1.9.0-rc.14',
      description: 'Docker container update manager',
      repository: 'https://github.com/CodesWhat/drydock',
      documentation: 'https://getdrydock.com/docs',
    }),
  ),

  http.get('/api/v1/debug/dump', () => {
    const dateOnly = new Date().toISOString().slice(0, 10);
    return HttpResponse.json(
      {
        generatedAt: new Date().toISOString(),
        server: { version: '1.9.0-rc.14', mode: 'demo' },
        summary: {
          containers: 25,
          watchers: 2,
          registries: 4,
          triggers: 6,
        },
      },
      {
        headers: {
          'Content-Disposition': `attachment; filename="drydock-debug-${dateOnly}.json"`,
        },
      },
    );
  }),
];
