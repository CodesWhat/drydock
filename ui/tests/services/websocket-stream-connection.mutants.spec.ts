import { createWebSocketStreamConnection } from '../../src/services/websocket-stream-connection';

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {}
}

interface Query {
  a?: string;
  b?: string;
}

function setup(overrides: Record<string, unknown> = {}) {
  const sockets: FakeSocket[] = [];
  const onMessage = vi.fn();
  const onStatus = vi.fn();
  const buildUrl = vi.fn(
    (query: Query, _location: Location) => `ws://test/?${JSON.stringify(query)}`,
  );
  const parseMessage = vi.fn((data: unknown) => (data === 'skip' ? null : { data }));
  const connection = createWebSocketStreamConnection<Query, { data: unknown }>({
    query: { a: '1' },
    onMessage,
    onStatus,
    buildUrl,
    parseMessage,
    location: { host: 'custom-host' } as Location,
    webSocketFactory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    ...overrides,
  });
  return { connection, sockets, onMessage, onStatus, buildUrl, parseMessage };
}

describe('websocket stream connection mutation guards', () => {
  test('passes the supplied location to buildUrl instead of window.location', () => {
    const location = { host: 'custom-host' } as Location;
    const { buildUrl } = setup({ location });
    expect(buildUrl).toHaveBeenCalledWith({ a: '1' }, location);
    expect(buildUrl.mock.calls[0]![1]).not.toBe(window.location);
  });

  test('falls back to window.location when none is supplied', () => {
    const { buildUrl } = setup({ location: undefined });
    expect(buildUrl.mock.calls[0]![1]).toBe(window.location);
  });

  test('pause closes the socket once and a repeated pause does nothing', () => {
    const { connection, sockets } = setup();
    connection.pause();
    connection.pause();
    expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
    expect(sockets[0]!.close).toHaveBeenCalledWith(1000, 'pause');
    expect(connection.isPaused()).toBe(true);
  });

  test('pause after close does not mark the connection paused', () => {
    const { connection } = setup();
    connection.close();
    connection.pause();
    expect(connection.isPaused()).toBe(false);
  });

  test('resume on a connection that is not paused opens no extra socket', () => {
    const { connection, sockets } = setup();
    connection.resume();
    expect(sockets).toHaveLength(1);
    expect(connection.isPaused()).toBe(false);
  });

  test('resume after pause reconnects and clears the paused flag', () => {
    const { connection, sockets } = setup();
    connection.pause();
    connection.resume();
    expect(sockets).toHaveLength(2);
    expect(connection.isPaused()).toBe(false);
  });

  test('resume after close stays paused and opens nothing', () => {
    const { connection, sockets } = setup();
    connection.pause();
    connection.close();
    connection.resume();
    expect(sockets).toHaveLength(1);
    expect(connection.isPaused()).toBe(true);
  });

  test('close closes once with the manual-close reason', () => {
    const { connection, sockets } = setup();
    connection.close();
    connection.close();
    expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
    expect(sockets[0]!.close).toHaveBeenCalledWith(1000, 'manual-close');
  });

  test('update merges the query and reconnects with a fresh socket', () => {
    const { connection, sockets, buildUrl } = setup();
    connection.update({ b: '2' });
    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.close).toHaveBeenCalledWith(1000, 'reconnect');
    expect(buildUrl).toHaveBeenLastCalledWith({ a: '1', b: '2' }, expect.anything());
  });

  test('reports connected only for the current socket', () => {
    const { connection, sockets, onStatus } = setup();
    connection.update({ b: '2' });
    sockets[0]!.onopen?.();
    expect(onStatus).not.toHaveBeenCalled();
    sockets[1]!.onopen?.();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith('connected');
  });

  test('delivers parsed messages, drops null parses and ignores stale sockets', () => {
    const { connection, sockets, onMessage, parseMessage } = setup();
    connection.update({ b: '2' });
    sockets[0]!.onmessage?.({ data: 'old' });
    expect(parseMessage).not.toHaveBeenCalled();
    sockets[1]!.onmessage?.({ data: 'skip' });
    expect(onMessage).not.toHaveBeenCalled();
    sockets[1]!.onmessage?.({ data: 'hello' });
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({ data: 'hello' });
  });

  test('close of the current socket reports disconnected once', () => {
    const { sockets, onStatus } = setup();
    sockets[0]!.onclose?.();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith('disconnected');
    sockets[0]!.onclose?.();
    expect(onStatus).toHaveBeenCalledTimes(1);
  });

  test('close of a stale socket reports nothing and keeps the current socket live', () => {
    const { connection, sockets, onStatus } = setup();
    connection.update({ b: '2' });
    sockets[0]!.onclose?.();
    expect(onStatus).not.toHaveBeenCalled();
    sockets[1]!.onopen?.();
    expect(onStatus).toHaveBeenCalledWith('connected');
  });

  test('close after pause or close of the connection reports nothing', () => {
    const paused = setup();
    paused.connection.pause();
    paused.sockets[0]!.onclose?.();
    expect(paused.onStatus).not.toHaveBeenCalled();
    const closed = setup();
    closed.connection.close();
    closed.sockets[0]!.onclose?.();
    expect(closed.onStatus).not.toHaveBeenCalled();
  });

  test('error on the current socket reports disconnected', () => {
    const { sockets, onStatus } = setup();
    sockets[0]!.onerror?.();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith('disconnected');
  });

  test('error on a stale socket reports nothing', () => {
    const { connection, sockets, onStatus } = setup();
    connection.update({ b: '2' });
    sockets[0]!.onerror?.();
    expect(onStatus).not.toHaveBeenCalled();
  });

  test('error after pause or close reports nothing', () => {
    const paused = setup();
    const pausedSocket = paused.sockets[0]!;
    paused.connection.pause();
    pausedSocket.onerror?.();
    expect(paused.onStatus).not.toHaveBeenCalled();
    const closed = setup();
    const closedSocket = closed.sockets[0]!;
    closed.connection.close();
    closedSocket.onerror?.();
    expect(closed.onStatus).not.toHaveBeenCalled();
  });

  test('socket events do not throw when no status callback is supplied', () => {
    const { sockets } = setup({ onStatus: undefined });
    expect(() => sockets[0]!.onopen?.()).not.toThrow();
    expect(() => sockets[0]!.onerror?.()).not.toThrow();
    expect(() => sockets[0]!.onclose?.()).not.toThrow();
  });
});
