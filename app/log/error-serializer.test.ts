import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import axios from 'axios';
import pino from 'pino';
import { serializeError } from './error-serializer.js';

async function captureLog(error: unknown): Promise<string> {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const logger = pino({ level: 'debug', serializers: { err: serializeError } }, stream);
  logger.child({ component: 'test' }).debug(error);
  return output;
}

async function failingRequest(url: string): Promise<unknown> {
  return axios
    .post(
      `${url}/botFAKE-URL-SECRET/sendMessage`,
      { text: 'FAKE-BODY-SECRET' },
      { headers: { Authorization: 'Bearer FAKE-HEADER-SECRET' }, timeout: 2000 },
    )
    .then(
      () => {
        throw new Error('request should have failed');
      },
      (error: unknown) => error,
    );
}

describe('serializeError', () => {
  test('a refused HTTP request logs no URL, header or body', async () => {
    const output = await captureLog(await failingRequest('http://127.0.0.1:9'));

    expect(output).not.toContain('FAKE-');
    expect(JSON.parse(output).err).toMatchObject({ type: 'AxiosError', code: 'ECONNREFUSED' });
  });

  test('a rejected HTTP request logs its status and no request or response data', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { 'x-echo': 'FAKE-RESPONSE-SECRET' });
      res.end('FAKE-RESPONSE-SECRET');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const output = await captureLog(await failingRequest(`http://127.0.0.1:${port}`));

      expect(output).not.toContain('FAKE-');
      expect(JSON.parse(output).err.status).toBe(401);
    } finally {
      server.close();
    }
  });

  test('keeps the fields needed for debugging', () => {
    const error = Object.assign(new TypeError('boom'), {
      code: 'E_TEST',
      errno: -61,
      syscall: 'connect',
      statusCode: 503,
      input: 'FAKE-INPUT',
    });

    expect(serializeError(error)).toEqual({
      type: 'TypeError',
      message: 'boom',
      stack: error.stack,
      code: 'E_TEST',
      errno: -61,
      syscall: 'connect',
      status: 503,
    });
  });

  test('applies the same fields to causes and grouped errors', () => {
    const inner = Object.assign(new Error('inner'), { config: { url: 'FAKE-URL' } });
    const group = new AggregateError([inner, 'not an error'], 'group', { cause: inner });

    const result = serializeError(group) as { cause: unknown; errors: unknown[] };

    const expected = { type: 'Error', message: 'inner', stack: inner.stack };
    expect(result.cause).toEqual(expected);
    expect(result.errors).toEqual([expected]);
  });

  test('stops at a circular cause', () => {
    const error = new Error('loop');
    error.cause = error;

    expect(JSON.stringify(serializeError(error)).match(/"message":"loop"/g)).toHaveLength(6);
  });

  test('handles error-like objects without a stack, and leaves other values alone', () => {
    const bare = Object.assign(Object.create(null), { message: 'bare' });
    expect(serializeError({ message: 'plain' })).toEqual({ type: 'Object', message: 'plain' });
    expect(serializeError(bare)).toEqual({ type: 'Error', message: 'bare' });
    expect(serializeError('text')).toBe('text');
    expect(serializeError(null)).toBeNull();
  });
});
