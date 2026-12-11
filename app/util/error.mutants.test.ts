import { describe, expect, test } from 'vitest';
import { getErrorChainMessage, getErrorMessage, getErrorStatusCode } from './error.js';

describe('getErrorMessage object payloads', () => {
  test('a function carrying a message is not treated as an error payload', () => {
    const callable = Object.assign(() => undefined, { message: 'from a function' });
    expect(getErrorMessage(callable, 'fallback')).toBe('fallback');
  });

  test('a plain object with a message is read', () => {
    expect(getErrorMessage({ message: 'from an object' }, 'fallback')).toBe('from an object');
  });
});

describe('getErrorChainMessage codes', () => {
  test('a string code is appended in brackets', () => {
    expect(
      getErrorChainMessage(Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })),
    ).toBe('fetch failed [ECONNREFUSED]');
  });

  test.each(['', '   ', 42, null, undefined])('a code of %j adds no suffix', (code) => {
    expect(getErrorChainMessage(Object.assign(new Error('fetch failed'), { code }))).toBe(
      'fetch failed',
    );
  });

  test('codes are read at every level of the cause chain', () => {
    const root = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    const top = new TypeError('fetch failed', { cause: root });
    expect(getErrorChainMessage(top)).toBe('fetch failed ← getaddrinfo ENOTFOUND [ENOTFOUND]');
  });
});

describe('getErrorStatusCode', () => {
  test.each([null, undefined, 0, '', 'oops'])('%j carries no status', (value) => {
    expect(getErrorStatusCode(value)).toBeUndefined();
    expect(getErrorStatusCode(value, true)).toBeUndefined();
  });

  test('reads response.status, status and statusCode in that order', () => {
    expect(getErrorStatusCode({ response: { status: 502 }, status: 404, statusCode: 500 })).toBe(
      502,
    );
    expect(getErrorStatusCode({ status: 404, statusCode: 500 })).toBe(404);
    expect(getErrorStatusCode({ statusCode: 500 })).toBe(500);
  });

  test('httpErrorsOnly keeps 400 and 599 but drops everything outside 4xx and 5xx', () => {
    expect(getErrorStatusCode({ status: 400 }, true)).toBe(400);
    expect(getErrorStatusCode({ status: 599 }, true)).toBe(599);
    expect(getErrorStatusCode({ status: 399 }, true)).toBeUndefined();
    expect(getErrorStatusCode({ status: 600 }, true)).toBeUndefined();
    expect(getErrorStatusCode({ status: 200 }, true)).toBeUndefined();
  });

  test('without httpErrorsOnly any numeric status counts', () => {
    expect(getErrorStatusCode({ status: 200 })).toBe(200);
  });

  test('an httpErrorsOnly miss on one field falls through to the next', () => {
    expect(getErrorStatusCode({ response: { status: 200 }, statusCode: 503 }, true)).toBe(503);
  });
});
