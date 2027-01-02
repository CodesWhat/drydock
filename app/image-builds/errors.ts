import { API_ERROR_CODES, type ApiErrorCode } from '../api/error-codes.js';

export const IMAGE_BUILDS_DISABLED_MESSAGE =
  'Image builds are disabled. Set DD_SERVER_FEATURE_IMAGEBUILDS=true to enable them';

/** A refusal with the HTTP status and code the API answers with. */
export class BuildError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BuildError';
  }
}

export const notFound = (what: string) =>
  new BuildError(404, API_ERROR_CODES.NOT_FOUND, `${what} not found`);

export const conflict = (message: string) => new BuildError(409, API_ERROR_CODES.CONFLICT, message);

export const badRequest = (message: string) =>
  new BuildError(400, API_ERROR_CODES.BAD_REQUEST, message);

export const unsupported = (message: string) =>
  new BuildError(422, API_ERROR_CODES.IMAGE_BUILD_UNSUPPORTED, message);
