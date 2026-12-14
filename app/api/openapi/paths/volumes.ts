import { errorResponse, jsonResponse } from '../common.js';

const volumeNamePathParam = {
  name: 'name',
  in: 'path',
  required: true,
  description: 'Docker volume name',
  schema: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$' },
} as const;

const volumePathQueryParam = {
  name: 'path',
  in: 'query',
  required: false,
  description:
    'Path inside the volume, with a leading slash for the volume root, e.g. /sub/dir. Defaults to the root. .. segments and NUL bytes are rejected, and no path is ever resolved through a symlink.',
  schema: { type: 'string', default: '/', maxLength: 4096 },
} as const;

const volumeWatcherQueryParam = {
  name: 'watcher',
  in: 'query',
  required: false,
  description:
    'Local Docker watcher (name or registry id) whose host holds the volume. Required when more than one local Docker watcher is registered.',
  schema: { type: 'string' },
} as const;

const AGENT_UNSUPPORTED_MESSAGE =
  'The watcher is hosted by an agent (volume browsing supports local watchers only), or Drydock is not running in a container on the watcher host so there is no image for the helper to reuse';

const attachmentHeaders = {
  'Content-Disposition': {
    description: 'attachment, with an ASCII fallback filename and an RFC 5987 filename*',
    schema: { type: 'string' },
  },
} as const;

export const volumePaths = {
  '/api/v1/volumes/{name}/files': {
    get: {
      tags: ['Volumes'],
      summary: 'List a directory of a Docker volume',
      description:
        "Read-only. Runs one listing inside a short-lived, locked-down helper container built from Drydock's own image with the volume mounted read-only. Symlinks are listed with their target as a string and never followed. At most 1000 entries are returned, with truncated set past that. Admin only (the admin scope for API keys). Audited as volume-browse.",
      operationId: 'listVolumeFiles',
      parameters: [volumeNamePathParam, volumePathQueryParam, volumeWatcherQueryParam],
      responses: {
        200: jsonResponse('Directory listing', {
          type: 'object',
          properties: {
            volume: { type: 'string' },
            watcher: { type: 'string' },
            path: { type: 'string' },
            entries: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  type: { type: 'string', enum: ['file', 'dir', 'symlink', 'other'] },
                  size: { type: 'integer' },
                  mtime: { type: ['string', 'null'], format: 'date-time' },
                  mode: { type: 'integer', description: 'Permission bits as a number' },
                  target: {
                    type: ['string', 'null'],
                    description: 'Symlinks only: the link target as written',
                  },
                },
                required: ['name', 'type', 'size', 'mtime', 'mode'],
                additionalProperties: false,
              },
            },
            truncated: { type: 'boolean' },
            inUse: {
              type: ['boolean', 'null'],
              description:
                'Whether a running container mounts the volume; null when the daemon could not say. Display only.',
            },
          },
          required: ['volume', 'watcher', 'path', 'entries', 'truncated', 'inUse'],
          additionalProperties: false,
        }),
        400: errorResponse(
          'Invalid volume name, path or watcher, a path through a symlink, or several local watchers without ?watcher=',
        ),
        401: errorResponse('Authentication required'),
        403: errorResponse(
          'Admin role or scope required, or the helper may not read the path (details.reason permission-denied)',
        ),
        404: errorResponse('Volume, watcher or path not found'),
        429: errorResponse('Rate limit exceeded'),
        501: errorResponse(AGENT_UNSUPPORTED_MESSAGE),
        502: errorResponse('The helper container failed or returned an unusable result'),
        504: errorResponse('The request timed out'),
      },
    },
  },
  '/api/v1/volumes/{name}/download': {
    get: {
      tags: ['Volumes'],
      summary: 'Download a file or directory of a Docker volume',
      description:
        'Read-only. Streams a tar of the file or directory, or with format=raw the bytes of one regular file. Symlinks are refused, as is any path through one. Downloads over the size cap (DD_VOLUME_BROWSER_MAX_DOWNLOAD_BYTES, default 512 MiB) are refused when the size is known up front and aborted mid-stream otherwise. Admin only (the admin scope for API keys). Audited as volume-download.',
      operationId: 'downloadVolumePath',
      parameters: [
        volumeNamePathParam,
        volumePathQueryParam,
        volumeWatcherQueryParam,
        {
          name: 'format',
          in: 'query',
          required: false,
          description: 'tar (default) streams a tar archive; raw streams one regular file as is',
          schema: { type: 'string', enum: ['tar', 'raw'], default: 'tar' },
        },
      ],
      responses: {
        200: {
          description: 'The archive or file',
          headers: attachmentHeaders,
          content: {
            'application/x-tar': { schema: { type: 'string', format: 'binary' } },
            'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
          },
        },
        400: errorResponse(
          'Invalid volume name, path, format or watcher, a symlink, a device or fifo, or raw requested for a directory',
        ),
        401: errorResponse('Authentication required'),
        403: errorResponse('Admin role or scope required, or the helper may not read the path'),
        404: errorResponse('Volume, watcher or path not found'),
        413: errorResponse('The file is larger than the download size cap'),
        429: errorResponse('Rate limit exceeded'),
        501: errorResponse(AGENT_UNSUPPORTED_MESSAGE),
        502: errorResponse('The helper container failed or returned an unusable result'),
        504: errorResponse('The request timed out before streaming started'),
      },
    },
  },
} as const;
