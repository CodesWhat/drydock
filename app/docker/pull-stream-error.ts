/**
 * The daemon reports a failed pull as a JSON object inside the progress stream,
 * and docker-modem's followProgress still finishes without an error. These
 * helpers turn that object into an Error.
 */

const NO_MESSAGE = 'Docker reported an image pull error without a message';

function readMessage(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function getPullStreamError(event: unknown): Error | undefined {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return undefined;
  }
  const { error, errorDetail } = event as {
    error?: unknown;
    errorDetail?: { message?: unknown; code?: unknown };
  };
  if (!error && !errorDetail) {
    return undefined;
  }
  const streamError: Error & { statusCode?: number } = new Error(
    readMessage(errorDetail?.message) ?? readMessage(error) ?? NO_MESSAGE,
  );
  const code = errorDetail?.code;
  if (Number.isInteger(code)) {
    streamError.statusCode = code as number;
  }
  return streamError;
}

export function findPullStreamError(output: unknown): Error | undefined {
  if (!Array.isArray(output)) {
    return undefined;
  }
  for (const event of output) {
    const streamError = getPullStreamError(event);
    if (streamError) {
      return streamError;
    }
  }
  return undefined;
}
