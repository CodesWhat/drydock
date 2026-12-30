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
  closed?: boolean;
  readableEnded?: boolean;
};

const guardedStreams = new WeakSet<PullStream>();

/** Swallows errors from a stream nobody reads any more, until it has closed. */
function guardUntilClosed(stream: PullStream): void {
  if (guardedStreams.has(stream)) {
    return;
  }
  guardedStreams.add(stream);
  const ignoreLateError = () => undefined;
  const release = () => {
    stream.removeListener('error', ignoreLateError);
    stream.removeListener('close', release);
  };
  stream.on?.('error', ignoreLateError);
  stream.on?.('close', release);
  // `closed` is set before the error and close events go out, so wait a turn
  // for anything still queued. A stream closed long ago never says so again.
  if (stream.closed) {
    setImmediate(release);
  }
}

/** Destroys a pull stream without letting cleanup replace the real failure. */
export function destroyPullStream(stream: PullStream | undefined): void {
  if (!stream) {
    return;
  }
  try {
    // A destroyed stream can still have its error to deliver.
    guardUntilClosed(stream);
    if (!stream.destroyed) {
      stream.destroy?.();
    }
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

/** Splits a response into events. Throws on an unreadable line or a daemon error. */
function createEventReader(onProgress?: (event: unknown) => void) {
  const decoder = new StringDecoder('utf8');
  let pending = '';

  const readLine = (line: string) => {
    const text = line.trim();
    if (!text) {
      return;
    }
    const event = parseLine(text);
    onProgress?.(event);
    const streamError = getPullStreamError(event);
    if (streamError) {
      throw streamError;
    }
  };

  return {
    write(chunk: Buffer | string) {
      const lines = (pending + decoder.write(chunk as Buffer)).split('\n');
      pending = lines.pop() as string;
      lines.forEach(readLine);
      if (pending.length > MAX_LINE_LENGTH) {
        throw new Error(UNREADABLE);
      }
    },
    end() {
      readLine(pending + decoder.end());
    },
  };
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
    const reader = createEventReader(onProgress);

    const detach = () => {
      // Guards the stream before our own error listener comes off: the
      // connection can still fail between the last line and its close.
      guardUntilClosed(stream);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', fail);
      stream.removeListener('close', onClose);
    };
    // An 'error' event can carry no value, so a failure never depends on having one.
    const fail = (error?: unknown) => {
      detach();
      destroyPullStream(stream);
      reject(error || new Error(CLOSED_EARLY));
    };
    const onData = (chunk: Buffer | string) => {
      try {
        reader.write(chunk);
      } catch (error: unknown) {
        fail(error);
      }
    };
    const onEnd = () => {
      try {
        reader.end();
        detach();
        resolve();
      } catch (error: unknown) {
        fail(error);
      }
    };
    const onClose = () => fail();

    // Its events have been and gone, so waiting would only run into the caller's timeout.
    if (stream.readableEnded || stream.destroyed) {
      fail();
      return;
    }
    stream.on('end', onEnd);
    stream.on('error', fail);
    stream.on('close', onClose);
    stream.on('data', onData);
  });
}
