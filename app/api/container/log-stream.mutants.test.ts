// Legacy session users consult the stored subject rows, so these tests that sit
// above the session validator answer from an empty TOTP store.
vi.mock('../../store/totp.js', () => ({
  getSubjectVersion: vi.fn(() => 0),
  getFactorBySubject: vi.fn(() => undefined),
  hasEnrolledUsername: vi.fn(() => false),
}));

import { EventEmitter } from 'node:events';
import * as registry from '../../registry/index.js';
import {
  createContainerLogStreamGateway,
  createDockerLogMessageDecoder,
  parseContainerLogStreamQuery,
} from './log-stream.js';

const MAX_VIEWER_BUFFER_BYTES = 1024 * 1024;
const STREAM_URL = '/api/v1/containers/c1/logs/stream';
const LINE = '2026-01-01T00:00:00.000000000Z hello\n';
const SOURCES = ['local', 'agent'] as const;

type Source = (typeof SOURCES)[number];

interface AgentHandlers {
  onChunk: (chunk: { stream: 'stdout' | 'stderr'; logs: string }) => void;
  onEnd: () => void;
  onError: (error: Error) => void;
}

function createViewer(overrides: Record<string, unknown> = {}) {
  return Object.assign(new EventEmitter(), {
    send: vi.fn(),
    close: vi.fn(),
    bufferedAmount: 0,
    ...overrides,
  });
}

function createUpgradeSocket() {
  return { destroyed: false, write: vi.fn(), destroy: vi.fn() };
}

function createGateway(dependencies: Record<string, unknown> = {}, viewer = createViewer()) {
  const handleUpgrade = vi.fn((_request, _socket, _head, callback: (socket: unknown) => void) =>
    callback(viewer),
  );
  const gateway = createContainerLogStreamGateway({
    getContainer: vi.fn(() => undefined),
    getWatchers: vi.fn(() => ({})),
    sessionMiddleware: (req: any, _res: unknown, next: (error?: unknown) => void) => {
      req.session = { passport: { user: '{"username":"alice"}' } };
      next();
    },
    webSocketServer: { handleUpgrade },
    isRateLimited: () => false,
    ...dependencies,
  } as any);
  const socket = createUpgradeSocket();
  const upgrade = (url = STREAM_URL) =>
    gateway.handleUpgrade(
      { url, headers: {}, socket: { remoteAddress: '127.0.0.1' } } as any,
      socket as any,
      Buffer.alloc(0),
    );
  return { upgrade, socket, handleUpgrade };
}

/** Opens a followed log stream from the local daemon or from an edge agent. */
async function openStream(source: Source, viewer = createViewer(), query = '') {
  const dockerStream = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const cancel = vi.fn();
  let handlers: AgentHandlers | undefined;
  const streamContainerLogs = vi.fn(
    (_id: string, _options: unknown, nextHandlers: AgentHandlers) => {
      handlers = nextHandlers;
      return { cancel };
    },
  );
  const { upgrade } = createGateway(
    {
      getContainer: () => ({
        id: 'c1',
        name: 'web',
        watcher: 'local',
        status: 'running',
        ...(source === 'agent' ? { agent: 'edge' } : {}),
      }),
      getWatchers: () => ({
        'docker.local': {
          dockerApi: { getContainer: () => ({ logs: async () => dockerStream }) },
        },
      }),
      getAgent: () => ({ edgeAdapter: { streamContainerLogs } }),
    },
    viewer,
  );
  const upgrading = upgrade(`${STREAM_URL}${query}`);
  if (source === 'local') {
    await upgrading;
  } else {
    await vi.waitFor(() => expect(streamContainerLogs).toHaveBeenCalled());
  }

  return {
    viewer,
    dockerStream,
    handlers: () => handlers as AgentHandlers,
    emit: (text: string) =>
      source === 'local'
        ? dockerStream.emit('data', text)
        : handlers?.onChunk({ stream: 'stdout', logs: text }),
    released: source === 'local' ? dockerStream.destroy : cancel,
  };
}

describe('api/container/log-stream upgrade routing', () => {
  test.each([
    ['/api/containers/c1/logs/stream', 1],
    ['/api/v1/containers/c1/logs/stream', 1],
    ['/proxy/api/v1/containers/c1/logs/stream', 0],
    ['/api/v1/containers/c1/logs/stream/extra', 0],
  ])('upgrades %s this many times: %i', async (url, upgrades) => {
    const { upgrade, handleUpgrade } = createGateway();

    await upgrade(url);

    expect(handleUpgrade).toHaveBeenCalledTimes(upgrades);
  });

  test('limits by client address when no key resolver is given', async () => {
    const isRateLimited = vi.fn(() => false);
    const { upgrade } = createGateway({ isRateLimited });

    await upgrade();

    expect(isRateLimited).toHaveBeenCalledWith('ip:127.0.0.1');
  });

  test('refuses a failed session lookup even when anonymous access is on', async () => {
    const anonymous = vi.spyOn(registry, 'isAnonymousAuthenticationActive').mockReturnValue(true);
    try {
      const { upgrade, socket, handleUpgrade } = createGateway({
        sessionMiddleware: (_req: unknown, _res: unknown, next: (error?: unknown) => void) =>
          next(new Error('session store down')),
      });

      await upgrade();

      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('401 Unauthorized'));
      expect(handleUpgrade).not.toHaveBeenCalled();
    } finally {
      anonymous.mockRestore();
    }
  });
});

describe('api/container/log-stream query and line decoding', () => {
  test.each([
    ['tail=0', { tail: 0 }],
    ['since=0', { since: 0 }],
    ['since=%201700000000%20', { since: 1700000000 }],
    ['since=2026-01-01', { since: 1767225600 }],
    ['since=12abc', { since: 0 }],
    ['since=1970-01-01T00:00:00Z', { since: 0 }],
    ['since=1969-12-31T00:00:00Z', { since: 0 }],
  ])('reads %s', (query, expected) => {
    expect(parseContainerLogStreamQuery(new URLSearchParams(query))).toMatchObject(expected);
  });

  test.each(['-5', '-1', '+5', ' -5 ', '-1.5'])('ignores the signed number since=%j', (since) => {
    expect(parseContainerLogStreamQuery(new URLSearchParams({ since })).since).toBe(0);
  });

  test('keeps the indentation of a line that has no timestamp', () => {
    const decoder = createDockerLogMessageDecoder();

    expect(decoder.push({ type: 'stdout', payload: ' indented\n' })).toEqual([
      { type: 'stdout', ts: '', line: ' indented' },
    ]);
  });

  test('flushes a partial line only once', () => {
    const decoder = createDockerLogMessageDecoder();
    decoder.push({ type: 'stderr', payload: 'partial' });

    expect(decoder.flush()).toHaveLength(1);
    expect(decoder.flush()).toEqual([]);
  });
});

describe('api/container/log-stream viewer lifecycle', () => {
  test.each([
    ['stdout=false', 'stderr'],
    ['stderr=false', 'stdout'],
  ])('with %s an agent stream still sends %s lines', async (query, kept) => {
    const stream = await openStream('agent', createViewer(), `?${query}`);

    stream.handlers().onChunk({ stream: 'stdout', logs: 'out\n' });
    stream.handlers().onChunk({ stream: 'stderr', logs: 'err\n' });

    expect(stream.viewer.send.mock.calls.map(([payload]) => JSON.parse(payload).type)).toEqual([
      kept,
    ]);
  });

  test.each(SOURCES)(
    'sends up to the %s viewer buffer limit and evicts one byte over it',
    async (source) => {
      const stream = await openStream(source);
      const { viewer } = stream;
      stream.emit(LINE);
      const bytes = Buffer.byteLength(viewer.send.mock.calls[0][0], 'utf8');

      viewer.bufferedAmount = MAX_VIEWER_BUFFER_BYTES - bytes;
      stream.emit(LINE);

      expect(viewer.send).toHaveBeenCalledTimes(2);
      expect(viewer.close).not.toHaveBeenCalled();

      viewer.bufferedAmount += 1;
      stream.emit(LINE);

      expect(viewer.send).toHaveBeenCalledTimes(2);
      expect(viewer.close).toHaveBeenCalledExactlyOnceWith(1013, 'Log viewer is too slow');
      expect(stream.released).toHaveBeenCalledTimes(1);
    },
  );

  test('does not report a normal end to a viewer evicted on the last agent line', async () => {
    const stream = await openStream('agent');
    stream.emit('unterminated');
    stream.viewer.bufferedAmount = MAX_VIEWER_BUFFER_BYTES;

    stream.handlers().onEnd();

    expect(stream.viewer.close).toHaveBeenCalledExactlyOnceWith(1013, 'Log viewer is too slow');
  });

  test('does not cancel an agent stream that already failed', async () => {
    const stream = await openStream('agent');

    stream.handlers().onError(new Error('connection closed'));

    expect(stream.viewer.close).toHaveBeenCalledWith(1011, 'Log stream error (connection closed)');
    expect(stream.released).not.toHaveBeenCalled();
  });

  test.each([
    ['of exactly 123 bytes', 'x'.repeat(104), `Log stream error (${'x'.repeat(104)})`],
    ['of 124 bytes', 'x'.repeat(105), `Log stream error (${'x'.repeat(105)}`],
    ['that would split a character', 'é'.repeat(60), `Log stream error (${'é'.repeat(52)}`],
  ])('fits a close reason %s into the WebSocket limit', async (_case, message, reason) => {
    const stream = await openStream('agent');

    stream.handlers().onError(new Error(message));

    expect(stream.viewer.close).toHaveBeenCalledWith(1011, reason);
  });

  test.each(SOURCES)(
    'releases the %s stream once for a viewer that cannot remove listeners',
    async (source) => {
      const stream = await openStream(source, createViewer({ off: undefined }));

      stream.viewer.emit('error', new Error('reset'));
      stream.viewer.emit('close');

      expect(stream.released).toHaveBeenCalledTimes(1);
    },
  );

  test.each(['end', 'error'])(
    'ignores later Docker stream events after the stream reports %s',
    async (first) => {
      const stream = await openStream('local');
      stream.dockerStream.on('error', () => {});

      stream.dockerStream.emit(first, new Error('gone'));
      stream.dockerStream.emit('end');
      stream.dockerStream.emit('error', new Error('late'));

      expect(stream.viewer.close).toHaveBeenCalledTimes(1);
      expect(stream.released).toHaveBeenCalledTimes(1);
    },
  );

  test('evicts a slow viewer when the agent reports data before returning its handle', async () => {
    const viewer = createViewer({ bufferedAmount: MAX_VIEWER_BUFFER_BYTES });
    let thrown: unknown;
    const { upgrade } = createGateway(
      {
        getContainer: () => ({ id: 'c1', status: 'running', agent: 'edge' }),
        getAgent: () => ({
          edgeAdapter: {
            streamContainerLogs: (_id: string, _options: unknown, handlers: AgentHandlers) => {
              try {
                handlers.onChunk({ stream: 'stdout', logs: LINE });
              } catch (error: unknown) {
                thrown = error;
              }
              return { cancel: () => {} };
            },
          },
        }),
      },
      viewer,
    );

    await upgrade();

    expect(thrown).toBeUndefined();
    expect(viewer.close).toHaveBeenCalledWith(1013, 'Log viewer is too slow');
  });
});

/** Upgrades a viewer whose logs() call stays open until the test settles it. */
async function openPendingStream(viewer = createViewer()) {
  const logs = Promise.withResolvers<unknown>();
  const dockerStream = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const requestLogs = vi.fn(() => logs.promise);
  const { upgrade } = createGateway(
    {
      getContainer: () => ({ id: 'c1', name: 'web', watcher: 'local', status: 'running' }),
      getWatchers: () => ({
        'docker.local': { dockerApi: { getContainer: () => ({ logs: requestLogs }) } },
      }),
    },
    viewer,
  );
  const upgraded = upgrade();
  await vi.waitFor(() => expect(requestLogs).toHaveBeenCalled());
  return { viewer, dockerStream, logs, upgraded };
}

// The gateway keeps one close listener of its own, which forgets the session socket.
function expectNoStreamListeners(viewer: EventEmitter) {
  expect(viewer.listenerCount('close')).toBe(1);
  expect(viewer.listenerCount('error')).toBe(0);
}

describe('api/container/log-stream viewer leaving while Docker opens the stream', () => {
  const emitsNothing = (viewer: ReturnType<typeof createViewer>) => {
    expect(viewer.send).not.toHaveBeenCalled();
    expect(viewer.close).not.toHaveBeenCalled();
  };

  test.each(['close', 'error'])(
    'destroys the stream that opens after the viewer emitted %s',
    async (event) => {
      const { viewer, dockerStream, logs, upgraded } = await openPendingStream();

      viewer.emit(event, new Error('reset'));
      logs.resolve(dockerStream);
      await upgraded;

      expect(dockerStream.destroy).toHaveBeenCalledTimes(1);
      expect(dockerStream.listenerCount('data')).toBe(0);
      emitsNothing(viewer);
      expectNoStreamListeners(viewer);
    },
  );

  test('destroys the stream once for a departed viewer that cannot remove listeners', async () => {
    const { viewer, dockerStream, logs, upgraded } = await openPendingStream(
      createViewer({ off: undefined }),
    );

    viewer.emit('error', new Error('reset'));
    viewer.emit('close');
    logs.resolve(dockerStream);
    await upgraded;
    viewer.emit('close');

    expect(dockerStream.destroy).toHaveBeenCalledTimes(1);
    emitsNothing(viewer);
  });

  test('sends none of a one-shot payload to a departed viewer', async () => {
    const { viewer, logs, upgraded } = await openPendingStream();

    viewer.emit('close');
    logs.resolve(Buffer.from(LINE));
    await upgraded;

    emitsNothing(viewer);
    expectNoStreamListeners(viewer);
  });

  test('says nothing when Docker fails after the viewer left', async () => {
    const { viewer, logs, upgraded } = await openPendingStream();

    viewer.emit('close');
    logs.reject(new Error('docker down'));
    await upgraded;

    emitsNothing(viewer);
    expectNoStreamListeners(viewer);
  });

  test('stops listening to a connected viewer when Docker fails', async () => {
    const { viewer, logs, upgraded } = await openPendingStream();

    logs.reject(new Error('docker down'));
    await upgraded;

    expect(viewer.close).toHaveBeenCalledExactlyOnceWith(1011, 'Unable to open logs (docker down)');
    expectNoStreamListeners(viewer);
  });

  test('stops listening to a connected viewer after a one-shot payload', async () => {
    const { viewer, logs, upgraded } = await openPendingStream();

    logs.resolve(Buffer.from(LINE));
    await upgraded;

    expect(viewer.send).toHaveBeenCalledTimes(1);
    expect(viewer.close).toHaveBeenCalledExactlyOnceWith(1000, 'Stream complete');
    expectNoStreamListeners(viewer);
  });

  test('releases the stream of a connected viewer once, when it leaves', async () => {
    const { viewer, dockerStream, logs, upgraded } = await openPendingStream();
    logs.resolve(dockerStream);
    await upgraded;
    dockerStream.emit('data', LINE);

    expect(viewer.send).toHaveBeenCalledTimes(1);
    expect(dockerStream.destroy).not.toHaveBeenCalled();

    viewer.emit('error', new Error('reset'));
    viewer.emit('close');

    expect(dockerStream.destroy).toHaveBeenCalledTimes(1);
    expectNoStreamListeners(viewer);
  });
});
