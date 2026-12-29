import { errorResponse, jsonResponse } from '../common.js';

export const gpuPaths = {
  '/api/v1/gpus': {
    get: {
      tags: ['Containers'],
      summary: 'Get GPU readings, the containers on each GPU and history',
      operationId: 'getGpus',
      parameters: [
        {
          name: 'range',
          in: 'query',
          required: false,
          description:
            'History of each GPU: 60 one-minute points for `1h`, 288 five-minute points for `24h`.',
          schema: { type: 'string', enum: ['1h', '24h'], default: '1h' },
        },
      ],
      responses: {
        200: jsonResponse('GPUs, their sources and unmatched GPU containers', {
          $ref: '#/components/schemas/GpuResponse',
        }),
        400: errorResponse('Unknown range'),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/gpus/stream': {
    get: {
      tags: ['Containers'],
      summary: 'Stream GPU readings via SSE',
      description:
        'Sends a `dd:gpus` event with the `GpuResponse` shape, without history, after each scrape. Fetch history again when `historyVersion` changes.',
      operationId: 'streamGpus',
      responses: {
        200: {
          description: 'SSE stream',
          content: {
            'text/event-stream': {
              schema: { type: 'string' },
            },
          },
        },
        401: errorResponse('Authentication required'),
      },
    },
  },
} as const;
