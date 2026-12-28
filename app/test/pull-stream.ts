import { PassThrough, Readable } from 'node:stream';

/** A Docker image pull response that sends the given chunks and then ends. */
export function pullStreamOf(...chunks: Array<string | Buffer>): Readable {
  return Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
}

/** A complete pull response, one JSON line per event, as the daemon sends it. */
export function createPullStream(...events: unknown[]): Readable {
  return pullStreamOf(...events.map((event) => `${JSON.stringify(event)}\r\n`));
}

/** A pull response that sends the chunks and then stays open. */
export function openPullStream(...chunks: Array<string | Buffer>): PassThrough {
  const stream = new PassThrough();
  for (const chunk of chunks) {
    stream.write(chunk);
  }
  return stream;
}

/**
 * The ways a pull response can go wrong or finish, shared by the updater and
 * scanner specs. `error` is unset when the pull has to succeed.
 */
export function pullResponseCases() {
  const throttled = Buffer.from(
    '{"error":"toomanyrequests: retry-after: 367.499µs, allowed: 44000/minute"}\n',
  );
  const split = throttled.indexOf('µ') + 1;
  return [
    {
      name: 'a complete error without a final newline',
      open: () => pullStreamOf('{"error":"manifest unknown"}'),
      error: 'manifest unknown',
    },
    {
      name: 'a truncated error',
      open: () => pullStreamOf('{"errorDetail":{"mess'),
      error: 'Docker sent an unreadable image pull response',
    },
    {
      name: 'a close after progress',
      open: () => {
        const stream = openPullStream();
        stream.write('{"status":"Downloading"}\n', () => setImmediate(() => stream.destroy()));
        return stream;
      },
      error: 'Docker closed the image pull before it finished',
    },
    {
      name: 'a bad line',
      open: () => openPullStream('not json\n'),
      error: 'Docker sent an unreadable image pull response',
    },
    {
      name: 'a multibyte character split across two chunks',
      open: () => pullStreamOf(throttled.subarray(0, split), throttled.subarray(split)),
      error: 'retry-after: 367.499µs',
    },
    {
      name: 'an error on a stream that stays open',
      open: () => openPullStream('{"error":"denied"}\n'),
      error: 'denied',
    },
    {
      name: 'a successful pull',
      open: () => createPullStream({ status: 'Pulling' }, { status: 'Pull complete' }),
    },
    {
      name: 'a successful pull without a final newline',
      open: () => pullStreamOf('{"status":"Pulling"}\n{"status":"Pull complete"}'),
    },
  ];
}
