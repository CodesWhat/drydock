import { EventEmitter } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';
import {
  createPullStream,
  openPullStream,
  pullResponseCases,
  pullStreamOf,
} from '../test/pull-stream.js';
import { destroyPullStream, getPullStreamError, readPullStream } from './pull-stream.js';

const FALLBACK = 'Docker reported an image pull error without a message';

describe('getPullStreamError', () => {
  test('prefers the trimmed errorDetail message', () => {
    expect(
      getPullStreamError({ errorDetail: { message: '  manifest unknown \n' }, error: 'other' })
        ?.message,
    ).toBe('manifest unknown');
  });

  test.each([
    [{ error: ' denied ' }],
    [{ error: 'denied', errorDetail: {} }],
    [{ error: 'denied', errorDetail: { message: '   ' } }],
    [{ error: 'denied', errorDetail: { message: 42 } }],
  ])('falls back to the error string for %j', (event) => {
    expect(getPullStreamError(event)?.message).toBe('denied');
  });

  test.each([
    [{ errorDetail: { code: 500 } }],
    [{ errorDetail: {} }],
    [{ errorDetail: true }],
    [{ error: {} }],
    [{ error: '   ' }],
    [{ error: 1 }],
    [{ error: '', errorDetail: { message: '' } }],
  ])('reports %j without a usable message', (event) => {
    expect(getPullStreamError(event)?.message).toBe(FALLBACK);
  });

  test.each([
    [null],
    [undefined],
    ['error'],
    [42],
    [[{ error: 'denied' }]],
    [{}],
    [{ error: '' }],
    [{ error: null, errorDetail: null }],
    [{ status: 'Downloading', id: 'abc', progressDetail: { current: 1, total: 2 } }],
  ])('returns undefined for %j', (event) => {
    expect(getPullStreamError(event)).toBeUndefined();
  });

  test('copies an integer errorDetail code to statusCode', () => {
    expect(getPullStreamError({ errorDetail: { code: 429, message: 'slow down' } })).toMatchObject({
      message: 'slow down',
      statusCode: 429,
    });
    expect(getPullStreamError({ errorDetail: { code: 500 } })).toMatchObject({ statusCode: 500 });
  });

  test.each([['429'], [4.5], [undefined]])('ignores a non-integer code %j', (code) => {
    expect(getPullStreamError({ errorDetail: { code, message: 'x' } })).not.toHaveProperty(
      'statusCode',
    );
  });
});

describe('readPullStream', () => {
  const UNREADABLE = 'Docker sent an unreadable image pull response';
  const CLOSED = 'Docker closed the image pull before it finished';

  /** Nothing of the reader's stays on the stream; the guard goes on close. */
  async function expectDetached(stream: Readable) {
    for (const event of ['data', 'end', 'close', 'error']) {
      await vi.waitFor(() => expect(stream.listenerCount(event)).toBe(0));
    }
  }

  test.each(pullResponseCases())('handles $name', async ({ open, error }) => {
    const stream = open();
    if (error) {
      await expect(readPullStream(stream)).rejects.toThrow(error);
      expect(stream.destroyed).toBe(true);
    } else {
      await expect(readPullStream(stream)).resolves.toBeUndefined();
    }
    await expectDetached(stream);
  });

  test('survives a late error after success and drops the guard on close', async () => {
    const stream = new PassThrough({ emitClose: false, autoDestroy: false });
    stream.end('{"status":"done"}\n');

    await readPullStream(stream);

    expect(() => stream.emit('error', new Error('late'))).not.toThrow();
    stream.emit('close');
    expect(stream.listenerCount('error')).toBe(0);
  });

  test('keeps one guard after a failure until the stream closes', async () => {
    const stream = new PassThrough({ emitClose: false });
    stream.write('{"error":"denied"}\n');

    await expect(readPullStream(stream)).rejects.toThrow('denied');

    expect(stream.listenerCount('error')).toBe(1);
    expect(() => stream.emit('error', new Error('late'))).not.toThrow();
    stream.emit('close');
    expect(stream.listenerCount('error')).toBe(0);
  });

  test.each([[undefined], [null], [''], [0]])(
    'rejects on an error event carrying %j',
    async (value) => {
      const stream = openPullStream();
      const reading = readPullStream(stream);
      stream.emit('error', value);

      await expect(reading).rejects.toThrow(CLOSED);
    },
  );

  test.each([
    [
      'already ended',
      async () => {
        // Never closes, so only readableEnded can tell.
        const stream = new PassThrough({ autoDestroy: false });
        stream.end();
        await new Promise((resolve) => stream.on('end', resolve).resume());
        return stream;
      },
    ],
    [
      'already closed',
      async () => {
        const stream = openPullStream();
        stream.destroy();
        await new Promise((resolve) => stream.on('close', resolve));
        return stream;
      },
    ],
    [
      'destroyed with its error still to come',
      async () => {
        const stream = openPullStream();
        stream.destroy(new Error('socket hang up'));
        return stream;
      },
    ],
  ])('rejects a stream that is %s at once', async (_name, prepare) => {
    const stream = await prepare();

    await expect(readPullStream(stream)).rejects.toThrow(CLOSED);
    expect(stream.listenerCount('data')).toBe(0);
  });

  test('reads a stream that has no state fields', async () => {
    const stream = new EventEmitter();
    const onProgress = vi.fn();
    const reading = readPullStream(stream as never, onProgress);
    stream.emit('data', '{"status":"done"}\n');
    stream.emit('end');

    await expect(reading).resolves.toBeUndefined();
    expect(onProgress).toHaveBeenCalledWith({ status: 'done' });
  });

  test('hands every event to onProgress, skipping blank lines', async () => {
    const onProgress = vi.fn();
    const stream = pullStreamOf('{"id":1}\r\n\r\n\n{"id"', ':2}\n  \n{"id":3}');

    await readPullStream(stream, onProgress);

    expect(onProgress.mock.calls).toEqual([[{ id: 1 }], [{ id: 2 }], [{ id: 3 }]]);
  });

  test('accepts string chunks from a stream with an encoding', async () => {
    const onProgress = vi.fn();
    const stream = createPullStream({ status: 'µ' }).setEncoding('utf8');

    await readPullStream(stream, onProgress);

    expect(onProgress).toHaveBeenCalledWith({ status: 'µ' });
  });

  test('stops at the first error', async () => {
    const onProgress = vi.fn();

    await expect(
      readPullStream(pullStreamOf('{"error":"first"}\n{"error":"second"}\n'), onProgress),
    ).rejects.toThrow('first');

    expect(onProgress).toHaveBeenCalledOnce();
  });

  test('rejects a line that never ends once it passes the size limit', async () => {
    const stream = openPullStream('x'.repeat(1024 * 1024 + 1));

    await expect(readPullStream(stream)).rejects.toThrow(UNREADABLE);
    expect(stream.destroyed).toBe(true);
  });

  test('keeps the first failure when the same chunk holds a second one', async () => {
    const stream = openPullStream(`{"error":"denied"}\n${'x'.repeat(1024 * 1024 + 1)}`);

    await expect(readPullStream(stream)).rejects.toThrow('denied');
  });

  test('rejects on a stream error', async () => {
    const stream = openPullStream();
    const reading = readPullStream(stream);
    stream.emit('error', new Error('socket hang up'));

    await expect(reading).rejects.toThrow('socket hang up');
    expect(stream.destroyed).toBe(true);
  });

  test('rejects on a close without a destroy call', async () => {
    const stream = openPullStream();
    const destroy = vi.spyOn(stream, 'destroy');
    const reading = readPullStream(stream);
    stream.emit('close');

    await expect(reading).rejects.toThrow(CLOSED);
    expect(destroy).toHaveBeenCalledOnce();
  });

  test('turns a throwing onProgress into a rejection', async () => {
    const stream = openPullStream('{"status":"Pulling"}\n');

    await expect(
      readPullStream(stream, () => {
        throw new Error('logger broke');
      }),
    ).rejects.toThrow('logger broke');
    expect(stream.destroyed).toBe(true);
  });

  test('rejects when the response is not a stream', async () => {
    await expect(readPullStream(undefined as never)).rejects.toThrow(TypeError);
  });
});

describe('destroyPullStream', () => {
  test.each([[undefined], [{}]])('ignores %j', (stream) => {
    expect(() => destroyPullStream(stream as never)).not.toThrow();
  });

  test('adds one guard however often it is called', () => {
    const stream = openPullStream();
    vi.spyOn(stream, 'destroy').mockReturnValue(stream);

    destroyPullStream(stream);
    destroyPullStream(stream);

    expect(stream.listenerCount('error')).toBe(1);
  });

  test('destroys once and swallows a later error', () => {
    const stream = new PassThrough();
    const destroy = vi.spyOn(stream, 'destroy');

    destroyPullStream(stream);
    destroyPullStream(stream);

    expect(destroy).toHaveBeenCalledOnce();
    expect(() => stream.emit('error', new Error('late'))).not.toThrow();
  });

  test('swallows a throwing destroy', () => {
    const stream = Object.assign(new PassThrough(), {
      destroy: () => {
        throw new Error('destroy failed');
      },
    });

    expect(() => destroyPullStream(stream)).not.toThrow();
  });
});
