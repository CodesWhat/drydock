const MAX_DEPTH = 5;

export interface SerializedError {
  type: string;
  message: string;
  stack?: string;
  code?: string | number;
  errno?: string | number;
  syscall?: string;
  status?: number;
  cause?: SerializedError;
  errors?: SerializedError[];
}

function isErrorLike(value: unknown): value is Record<string, unknown> & { message: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

function getStatus(error: Record<string, unknown>): number | undefined {
  const response = error.response as { status?: unknown; statusCode?: unknown } | null | undefined;
  return [response?.status, response?.statusCode, error.status, error.statusCode].find(
    (status): status is number => typeof status === 'number',
  );
}

function serialize(error: Record<string, unknown> & { message: string }, depth: number) {
  const serialized: SerializedError = {
    type: error.constructor?.name ?? 'Error',
    message: error.message,
  };
  if (typeof error.stack === 'string') {
    serialized.stack = error.stack;
  }
  for (const key of ['code', 'errno'] as const) {
    const value = error[key];
    if (typeof value === 'string' || typeof value === 'number') {
      serialized[key] = value;
    }
  }
  if (typeof error.syscall === 'string') {
    serialized.syscall = error.syscall;
  }
  const status = getStatus(error);
  if (status !== undefined) {
    serialized.status = status;
  }
  if (depth < MAX_DEPTH) {
    if (isErrorLike(error.cause)) {
      serialized.cause = serialize(error.cause, depth + 1);
    }
    if (Array.isArray(error.errors)) {
      serialized.errors = error.errors
        .filter(isErrorLike)
        .map((nested) => serialize(nested, depth + 1));
    }
  }
  return serialized;
}

/**
 * Pino's own serializer copies every property of an error. HTTP client errors
 * carry the request URL, headers and body, which can hold credentials, so only
 * named fields are logged.
 */
export function serializeError(error: unknown): unknown {
  return isErrorLike(error) ? serialize(error, 0) : error;
}
