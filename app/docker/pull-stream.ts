import { StringDecoder } from 'node:string_decoder';

/**
 * Reads the progress stream of a daemon image pull. The daemon reports a failed
 * pull as a JSON object inside that stream, and docker-modem's followProgress
 * misses that, unterminated last lines, early closes and split characters.
 */

const NO_MESSAGE = 'Docker reported an image pull error without a message';
const UNREADABLE = 'Docker sent an unreadable image pull response';
const CLOSED_EARLY = 'Docker closed the image pull before it finished';
// Progress lines are a few hundred bytes. This only bounds a line that never ends.
const MAX_LINE_LENGTH = 1024 * 1024;

export type PullStream = NodeJS.ReadableStream & {
  destroy?: () => unknown;
  destroyed?: boolean;
};

const ignoreLateError = () => undefined;

/** Destroys a pull stream without letting cleanup replace the real failure. */
export function destroyPullStream(stream: PullStream | undefined): void {
  if (stream?.destroyed) {
    return;
  }
  try {
    stream?.on?.('error', ignoreLateError);
    stream?.destroy?.();
  } catch {
    // The caller already has the failure that matters.
  }
}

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

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(UNREADABLE);
  }
}

/**
 * Resolves once the pull response ends cleanly. Rejects, and destroys the
 * stream, on the first daemon error, unreadable line, stream error, early close
 * or throwing `onProgress`.
 */
export function readPullStream(
  stream: PullStream,
  onProgress?: (event: unknown) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let finished = false;

    const finish = (error?: unknown) => {
      if (finished) {
        return;
      }
      finished = true;
      // Added before the others come off, so an error is never unhandled.
      stream.on('error', ignoreLateError);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', finish);
      stream.removeListener('close', onClose);
      if (error) {
        destroyPullStream(stream);
        reject(error);
      } else {
        resolve();
      }
    };
    const readLine = (line: string) => {
      const text = line.trim();
      if (finished || !text) {
        return;
      }
      const event = parseLine(text);
      onProgress?.(event);
      const streamError = getPullStreamError(event);
      if (streamError) {
        finish(streamError);
      }
    };
    const onData = (chunk: Buffer | string) => {
      try {
        const lines = (pending + decoder.write(chunk as Buffer)).split('\n');
        pending = lines.pop() as string;
        lines.forEach(readLine);
        if (pending.length > MAX_LINE_LENGTH) {
          finish(new Error(UNREADABLE));
        }
      } catch (error: unknown) {
        finish(error);
      }
    };
    const onEnd = () => {
      try {
        readLine(pending + decoder.end());
        finish();
      } catch (error: unknown) {
        finish(error);
      }
    };
    const onClose = () => finish(new Error(CLOSED_EARLY));

    stream.on('end', onEnd);
    stream.on('error', finish);
    stream.on('close', onClose);
    stream.on('data', onData);
  });
}
