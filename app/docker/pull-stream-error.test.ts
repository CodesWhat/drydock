import { findPullStreamError, getPullStreamError } from './pull-stream-error.js';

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

describe('findPullStreamError', () => {
  test('returns the first error in the output', () => {
    expect(
      findPullStreamError([{ status: 'Pulling' }, { error: 'first' }, { error: 'second' }])
        ?.message,
    ).toBe('first');
  });

  test.each([[undefined], [null], [{ error: 'denied' }], [[]], [[{ status: 'done' }]]])(
    'returns undefined for %j',
    (output) => {
      expect(findPullStreamError(output)).toBeUndefined();
    },
  );
});
