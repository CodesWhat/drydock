import { readJsonResponse } from '../utils/api';
import { failureReason, readFailureReason } from './config-editor';

/** One entry of a file watcher's image list, as the editor API reports it. */
export interface WatcherImageEntry {
  name: string;
  image: string;
  labels: Record<string, string>;
  /** The entry as written in the file: a bare image string or a map. */
  raw: unknown;
}

export interface WatcherImageProblem {
  /** Zero-based position in the request's `changes`. */
  change?: number;
  /** One-based position in the resulting list. */
  entry?: number;
  message: string;
}

export interface WatcherImagesSnapshot {
  watcher: string;
  path: string;
  available: boolean;
  revision?: string;
  writable: boolean;
  readOnlyReason?: string;
  entries: WatcherImageEntry[];
  errors?: WatcherImageProblem[];
}

/** What an `add` or `set` writes: a bare image reference or a map the watcher validates. */
export type WatcherImageEntryInput =
  | string
  | { image: string; name?: string; labels?: Record<string, string>; tag?: unknown };

export type WatcherImageChange =
  | { operation: 'add'; entry: WatcherImageEntryInput }
  | { operation: 'set'; name: string; entry: WatcherImageEntryInput }
  | { operation: 'remove'; name: string };

export interface WatcherImagesRequest {
  revision: string;
  changes: WatcherImageChange[];
}

export interface WatcherImagesOutcome {
  status: number;
  saved: boolean;
  applied: boolean;
  revision?: string;
  readOnlyReason?: string;
  added: string[];
  changed: Array<{ from: string; to: string }>;
  removed: string[];
  entries?: WatcherImageEntry[];
  errors: WatcherImageProblem[];
}

export class WatcherImagesHttpError extends Error {
  constructor(
    public status: number,
    public reason?: string,
  ) {
    super(`Watcher image list HTTP ${status}`);
  }
}

function endpoint(watcher: string) {
  return `/api/v1/config/editor/watchers/${encodeURIComponent(watcher)}/images`;
}

export async function getWatcherImages(watcher: string): Promise<WatcherImagesSnapshot> {
  const response = await fetch(endpoint(watcher), {
    credentials: 'include',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw new WatcherImagesHttpError(response.status, await readFailureReason(response));
  return readJsonResponse<WatcherImagesSnapshot>(response, 'Watcher image list');
}

export async function saveWatcherImages(
  watcher: string,
  request: WatcherImagesRequest,
): Promise<WatcherImagesOutcome> {
  const response = await fetch(endpoint(watcher), {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(15000),
  });
  let body: Partial<WatcherImagesOutcome> | null;
  try {
    body = await readJsonResponse<Partial<WatcherImagesOutcome> | null>(
      response,
      'Watcher image list',
    );
  } catch (error) {
    if (!response.ok) throw new WatcherImagesHttpError(response.status);
    throw error;
  }
  if (
    typeof body?.saved !== 'boolean' ||
    typeof body.applied !== 'boolean' ||
    !Array.isArray(body.errors)
  )
    throw new WatcherImagesHttpError(response.status, failureReason(body));
  return { ...body, status: response.status } as WatcherImagesOutcome;
}
