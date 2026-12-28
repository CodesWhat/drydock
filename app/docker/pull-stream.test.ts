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

  function expectDetached(stream: Readable) {
    expect(stream.listenerCount('data')).toBe(0);
    expect(stream.listenerCount('end')).toBe(0);
    expect(stream.listenerCount('close')).toBe(0);
    expect(() => stream.emit('error', new Error('late'))).not.toThrow();
  }

  test.each(pullResponseCases())('handles $name', async ({ open, error }) => {
    const stream = open();
    if (error) {
      await expect(readPullStream(stream)).rejects.toThrow(error);
      expect(stream.destroyed).toBe(true);
    } else {
      await expect(readPullStream(stream)).resolves.toBeUndefined();
    }
    expectDetached(stream);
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
