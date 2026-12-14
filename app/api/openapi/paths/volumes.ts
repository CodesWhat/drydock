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
  "The watcher is hosted by an agent (volume browsing supports local watchers only), or Drydock's own container is not on the watcher's Docker host (not running in a container there, or the watcher reaches a different daemon over TCP or SSH) so there is no image for the helper to reuse";

const volumeUploadResultSchema = {
  type: 'object',
  properties: {
    volume: { type: 'string' },
    watcher: { type: 'string' },
    path: { type: 'string' },
    size: { type: 'integer', description: 'Bytes written' },
    overwrite: { type: 'boolean' },
    replaced: { type: 'boolean', description: 'An existing file was replaced' },
    inUse: {
      type: ['boolean', 'null'],
      description:
        'Whether a running container mounts the volume; null when the daemon could not say. Display only: the upload is not blocked.',
    },
  },
  required: ['volume', 'watcher', 'path', 'size', 'overwrite', 'replaced', 'inUse'],
  additionalProperties: false,
} as const;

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
    put: {
      tags: ['Volumes'],
      summary: 'Upload one file into a Docker volume',
      description:
        'The body is the raw bytes of one file (application/octet-stream) and path is the full path of the file to write, e.g. /sub/dir/notes.txt. Content-Length is required: the upload is streamed to a short-lived helper container with the volume mounted read-write, never buffered. The parent directory must exist, no component of the path may be a symlink, and the target must not be a directory or a special file. An existing file is a 409 unless overwrite=true. A new file gets the owner of its parent directory and mode 0644; a file that overwrite replaces keeps its owner and permission bits. Directory and archive uploads are not supported. The upload size cap is DD_VOLUME_BROWSER_MAX_UPLOAD_BYTES (default 512 MiB). Node closes a request that takes longer than 5 minutes to arrive (its default requestTimeout, which Drydock does not change), so a large upload over a slow link can be cut off with a 408. Admin only (the admin scope for API keys). Audited as volume-upload. inUse reports whether a running container mounts the volume so a client can warn; the upload is not blocked.',
      operationId: 'uploadVolumeFile',
      parameters: [
        volumeNamePathParam,
        {
          name: 'path',
          in: 'query',
          required: true,
          description:
            'Full path of the file to write inside the volume, e.g. /sub/dir/notes.txt. The last segment is the file name: at most 255 bytes, no NUL. .. segments and NUL bytes are rejected.',
          schema: { type: 'string', maxLength: 4096 },
        },
        volumeWatcherQueryParam,
        {
          name: 'overwrite',
          in: 'query',
          required: false,
          description:
            'true replaces an existing regular file; false (default) answers 409 instead',
          schema: { type: 'string', enum: ['true', 'false'], default: 'false' },
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
        },
      },
      responses: {
        200: jsonResponse('An existing file was replaced', volumeUploadResultSchema),
        201: jsonResponse('A new file was written', volumeUploadResultSchema),
        400: errorResponse(
          'Invalid volume name, path, file name, overwrite, watcher or Content-Length, a path through a symlink, a directory or special file as the target, or a body that does not match its Content-Length',
        ),
        401: errorResponse('Authentication required'),
        403: errorResponse('Admin role or scope required, or the helper may not write the path'),
        404: errorResponse('Volume, watcher or parent directory not found'),
        409: errorResponse('A file already exists at the path and overwrite is not true'),
        411: errorResponse('Content-Length is missing'),
        413: errorResponse('The file is larger than the upload size cap'),
        415: errorResponse('Content-Type is not application/octet-stream'),
        429: errorResponse('Rate limit exceeded'),
        501: errorResponse(AGENT_UNSUPPORTED_MESSAGE),
        502: errorResponse('The helper container failed or returned an unusable result'),
        504: errorResponse('The upload timed out'),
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
