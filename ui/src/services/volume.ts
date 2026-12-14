import { ApiError } from '../utils/error';

const VOLUMES_API_BASE = '/api/v1/volumes';

export type VolumeEntryType = 'file' | 'dir' | 'symlink' | 'other';

export interface VolumeEntry {
  name: string;
  type: VolumeEntryType;
  size: number;
  mtime: string | null;
  mode: number;
  /** Symlinks only: where the link points, as written. Never followed. */
  target?: string | null;
}

export interface VolumeListing {
  volume: string;
  watcher: string;
  path: string;
  entries: VolumeEntry[];
  truncated: boolean;
  /** Whether a running container mounts the volume; null when the daemon could not say. */
  inUse: boolean | null;
}

export interface VolumeUploadResult {
  volume: string;
  watcher: string;
  path: string;
  size: number;
  overwrite: boolean;
  replaced: boolean;
  inUse: boolean | null;
}

/** A failed volume request: the HTTP status and the server's machine-readable reason, if it sent one. */
export class VolumeApiError extends ApiError {
  readonly reason: string | undefined;

  constructor(message: string, status: number, reason?: string) {
    super(message, status);
    this.name = 'VolumeApiError';
    this.reason = reason;
  }
}

function filesUrl(volume: string, query: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      params.set(key, value);
    }
  }
  return `${VOLUMES_API_BASE}/${encodeURIComponent(volume)}/files?${params.toString()}`;
}

/**
 * The server answers errors as `{ error, details: { reason } }`, except the
 * rate limiter, which sends plain text. Either way the status decides what the
 * caller shows.
 */
async function toVolumeApiError(response: Response): Promise<VolumeApiError> {
  let message = response.statusText || `HTTP ${response.status}`;
  let reason: string | undefined;
  try {
    const text = await response.text();
    try {
      const body = JSON.parse(text) as { error?: unknown; details?: { reason?: unknown } };
      if (typeof body.error === 'string' && body.error.trim()) {
        message = body.error;
      }
      if (typeof body.details?.reason === 'string') {
        reason = body.details.reason;
      }
    } catch {
      if (text.trim()) {
        message = text.trim();
      }
    }
  } catch {
    // The body is context only; the status line above still says what failed.
  }
  return new VolumeApiError(message, response.status, reason);
}

/**
 * List one directory of a volume.
 * @param volume - the volume name
 * @param path - the directory, with a leading slash; `/` is the volume root
 * @param watcher - the Docker watcher whose host holds the volume
 */
export async function listVolumeFiles(
  volume: string,
  path: string,
  watcher?: string,
): Promise<VolumeListing> {
  const response = await fetch(filesUrl(volume, { path, watcher }), { credentials: 'include' });
  if (!response.ok) {
    throw await toVolumeApiError(response);
  }
  return (await response.json()) as VolumeListing;
}

/**
 * Where a browser downloads a file or directory from. A file is raw, a
 * directory is a tar. The server answers with an attachment, so navigating
 * there saves the file instead of leaving the page.
 */
export function getVolumeDownloadUrl(
  volume: string,
  path: string,
  format: 'raw' | 'tar',
  watcher?: string,
): string {
  const params = new URLSearchParams({ path, format });
  if (watcher !== undefined) {
    params.set('watcher', watcher);
  }
  return `${VOLUMES_API_BASE}/${encodeURIComponent(volume)}/download?${params.toString()}`;
}

/**
 * Upload one file. The body is the file itself, so the browser sends its
 * Content-Length and streams it without reading it into memory.
 * @param volume - the volume name
 * @param path - the full path of the file to write, e.g. `/dir/notes.txt`
 * @param file - the file to send
 * @param options - `overwrite` replaces an existing file instead of failing with a 409
 */
export async function uploadVolumeFile(
  volume: string,
  path: string,
  file: File,
  options: { watcher?: string; overwrite?: boolean } = {},
): Promise<VolumeUploadResult> {
  const response = await fetch(
    filesUrl(volume, {
      path,
      watcher: options.watcher,
      overwrite: options.overwrite ? 'true' : undefined,
    }),
    {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    },
  );
  if (!response.ok) {
    throw await toVolumeApiError(response);
  }
  return (await response.json()) as VolumeUploadResult;
}

/** The byte limit named in a 413 message ("... larger than the 1024 byte upload limit"), if there is one. */
export function readUploadLimit(error: VolumeApiError): number | undefined {
  const match = /(\d+) byte/.exec(error.message);
  return match ? Number(match[1]) : undefined;
}
