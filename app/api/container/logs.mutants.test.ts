import { EventEmitter } from 'node:events';
import { createMockResponse } from '../../test/helpers.js';
import {
  ContainerLogPayloadTooLargeError,
  createLogHandlers,
  getBoundedLocalDockerLogs,
  parseContainerLogDownloadQuery,
  parseSinceQueryParam,
} from './logs.js';

const MAX_BYTES = 16 * 1024 * 1024;
const OPTIONS = {
  stdout: true,
  stderr: true,
  follow: false,
  tail: 10,
  since: 0,
  timestamps: true,
};
const CONTAINER = { id: 'c1', name: 'web', watcher: 'local', status: 'running' };

type DialCallback = (error: unknown, value?: unknown) => void;

function startRead(signal?: AbortSignal) {
  let callback: DialCallback | undefined;
  const dial = vi.fn((_options: unknown, next: DialCallback) => {
    callback = next;
  });
  const reading = getBoundedLocalDockerLogs(
    { modem: { dial }, logs: vi.fn() },
    'c1',
    OPTIONS,
    signal,
  );
  return { reading, dial, answer: callback as DialCallback };
}

async function download({
  container = CONTAINER,
  agent,
  watchers = {},
  headers = {},
}: {
  container?: Record<string, unknown> | null;
  agent?: unknown;
  watchers?: Record<string, unknown>;
  headers?: Record<string, string>;
} = {}) {
  const handlers = createLogHandlers({
    storeContainer: { getContainer: () => (container ?? undefined) as never },
    getAgent: () => agent as never,
    getWatchers: () => watchers,
    getErrorMessage: () => 'error',
  });
  const res = createMockResponse();
  await handlers.getContainerLogs({ params: { id: 'c1' }, query: {}, headers } as any, res as any);
  return res;
}

const agentAnswering = (logs: string) => ({
  container: { ...CONTAINER, agent: 'edge' },
  agent: { getContainerLogs: async () => ({ logs }) },
});

describe('api/container/logs since parameter', () => {
  test.each([
    [' 1700000000 ', 1700000000],
    ['2026-01-01', 1767225600],
    ['0', 0],
    ['1969-12-31T00:00:00Z', 0],
  ])('reads since=%j as %i', (since, expected) => {
    expect(parseContainerLogDownloadQuery({ since }).since).toBe(expected);
  });
});

describe('api/container/logs signed since values', () => {
  test.each(['-5', '-1', '+5', ' -5 ', '-1.5'])(
    'returns the fallback for the signed number %j',
    (since) => {
      expect(parseSinceQueryParam(since, 42)).toBe(42);
      expect(parseContainerLogDownloadQuery({ since }).since).toBe(0);
    },
  );

  test.each([
    ['1969-12-31T00:00:00Z', 42],
    ['2026-01-01T00:00:00+02:00', 1767218400],
    ['5', 5],
  ])('still reads since=%j as %i', (since, expected) => {
    expect(parseSinceQueryParam(since, 42)).toBe(expected);
  });
});

describe('api/container/logs download responses', () => {
  test('serves a log of exactly the download limit', async () => {
    const res = await download(agentAnswering('x'.repeat(MAX_BYTES)));

    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('sends plain text that varies by encoding when gzip is not accepted', async () => {
    const res = await download({
      ...agentAnswering('line\n'),
      headers: { 'accept-encoding': 'br' },
    });

    expect(res.setHeader).toHaveBeenCalledWith('Vary', 'Accept-Encoding');
    expect(res.setHeader).not.toHaveBeenCalledWith('Content-Encoding', expect.anything());
    expect(res.send).toHaveBeenCalledWith('line\n');
  });

  test('says when the container does not exist', async () => {
    const res = await download({ container: null });

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Container not found' }),
    );
  });

  test('says there is no watcher when the registered one has no Docker API', async () => {
    const res = await download({ watchers: { 'docker.local': {} } });

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'No watcher found for container c1' }),
    );
  });
});

describe('getBoundedLocalDockerLogs', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test('tells the Docker modem which status codes are failures', async () => {
    const { reading, dial, answer } = startRead();
    answer(new Error('stop'));

    await expect(reading).rejects.toThrow('stop');
    expect(dial).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
      }),
      expect.any(Function),
    );
  });

  test('rejects with the dial error', async () => {
    const { reading, answer } = startRead();

    answer(new Error('daemon unreachable'));

    await expect(reading).rejects.toThrow('daemon unreachable');
  });

  test.each([null, undefined, {}, 'text'])('rejects %j in place of a log stream', async (value) => {
    const { reading, answer } = startRead();

    answer(null, value);

    await expect(reading).rejects.toThrow('Docker log response is not a readable stream');
  });

  test('rejects when the stream closes early', async () => {
    const { reading, answer } = startRead();
    const stream = new EventEmitter();
    answer(null, stream);

    stream.emit('close');

    await expect(reading).rejects.toThrow('Docker log stream closed before completion');
  });

  test('keeps a read of exactly the download limit', async () => {
    const { reading, answer } = startRead();
    const stream = new EventEmitter();
    answer(null, stream);

    stream.emit('data', Buffer.alloc(MAX_BYTES));
    stream.emit('end');

    await expect(reading).resolves.toHaveLength(MAX_BYTES);
  });

  test('gives up past the limit on a stream that cannot be destroyed', async () => {
    const { reading, answer } = startRead();
    const stream = new EventEmitter();
    answer(null, stream);

    expect(() => stream.emit('data', Buffer.alloc(MAX_BYTES + 1))).not.toThrow();

    await expect(reading).rejects.toBeInstanceOf(ContainerLogPayloadTooLargeError);
  });

  test('times out on a stream that cannot be destroyed', async () => {
    vi.useFakeTimers();
    vi.stubEnv('DD_OUTBOUND_HTTP_TIMEOUT_MS', '100');
    const { reading, answer } = startRead();
    answer(null, new EventEmitter());
    const rejected = expect(reading).rejects.toThrow('Docker log stream timed out');

    await vi.advanceTimersByTimeAsync(100);

    await rejected;
  });

  test('cancels a stream that cannot be destroyed', async () => {
    const controller = new AbortController();
    const { reading, answer } = startRead(controller.signal);
    answer(null, new EventEmitter());

    controller.abort();

    await expect(reading).rejects.toThrow('Docker log read cancelled');
    // An error thrown by an abort listener is raised on a later tick.
    await new Promise((resolve) => setImmediate(resolve));
  });

  test('ignores a late stream that cannot be destroyed', async () => {
    const controller = new AbortController();
    const { reading, answer } = startRead(controller.signal);
    controller.abort();
    await expect(reading).rejects.toThrow('Docker log read cancelled');

    expect(() => answer(null, new EventEmitter())).not.toThrow();
  });
});
