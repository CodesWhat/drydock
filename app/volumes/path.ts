import path from 'node:path';
import { VolumeBrowserError } from './errors.js';

/** Where the helper container mounts the volume. */
export const VOLUME_ROOT = '/v';

const MAX_PATH_LENGTH = 4096;

export interface VolumePath {
  /** Volume-relative path with a leading slash, e.g. `/sub/dir`; `/` is the volume root. */
  relative: string;
  /** The same path inside the helper container, e.g. `/v/sub/dir`. */
  absolute: string;
  /** Last path segment; empty for the volume root. */
  name: string;
}

function invalid(message: string): VolumeBrowserError {
  return new VolumeBrowserError(400, message, 'invalid-path');
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hasTraversal(value: string): boolean {
  return value.split('/').some((segment) => segment === '..');
}

/**
 * Turn the `path` query value into a path inside the helper's `/v` mount.
 *
 * Every path is volume-relative: a leading slash means the volume root, never
 * the helper's own filesystem, so `/etc/passwd` is `/v/etc/passwd`. A `..`
 * segment is rejected outright, raw or after one more percent-decode (a client
 * that double-encodes it), rather than resolved, so there is nothing to
 * escape with. NUL bytes are rejected the same way.
 * @param raw - the query value; undefined or empty means the volume root
 */
export function normalizeVolumePath(raw: unknown): VolumePath {
  // Stryker disable next-line ConditionalExpression,StringLiteral: an empty string that skips this check normalises to `/` further down, the same result
  if (raw === undefined || raw === '') {
    return normalizeVolumePath('/');
  }
  if (typeof raw !== 'string') {
    throw invalid('path must be a single string');
  }
  if (raw.length > MAX_PATH_LENGTH) {
    throw invalid(`path must be at most ${MAX_PATH_LENGTH} characters`);
  }
  const decoded = decodeOnce(raw);
  if (raw.includes('\0') || decoded.includes('\0')) {
    throw invalid('path must not contain NUL bytes');
  }
  if (hasTraversal(raw) || hasTraversal(decoded)) {
    throw invalid('path must not contain .. segments');
  }

  const normalized = path.posix.normalize(`/${raw}`);
  // Stryker disable next-line Regex: normalize() leaves at most one trailing slash, so `/+` and `/` strip the same thing
  const relative = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  // The slash added above counts too, or an accepted path could be too long to accept again.
  if (relative.length > MAX_PATH_LENGTH) {
    throw invalid(`path must be at most ${MAX_PATH_LENGTH} characters`);
  }
  return {
    relative,
    absolute: relative === '/' ? VOLUME_ROOT : `${VOLUME_ROOT}${relative}`,
    name: path.posix.basename(relative),
  };
}
