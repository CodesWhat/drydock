import { createSystemLogStreamConnection } from '@/services/system-log-stream';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }
}

function open(onMessage: (entry: unknown) => void) {
  MockWebSocket.instances = [];
  createSystemLogStreamConnection({
    onMessage,
    webSocketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    location: { protocol: 'http:', host: 'localhost:3000' } as Location,
  });
  const socket = MockWebSocket.instances[0];
  return (payload: unknown) =>
    socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }));
}

const valid = {
  timestamp: 1000,
  displayTimestamp: '[00:00:01.000]',
  level: 'info',
  component: 'api',
  msg: 'hello',
};

describe('system-log-stream mutation guards', () => {
  it('ignores entries whose timestamp is missing or not a number', () => {
    const onMessage = vi.fn();
    const send = open(onMessage);

    const { timestamp: _omitted, ...withoutTimestamp } = valid;
    send(withoutTimestamp);
    send({ ...valid, timestamp: '1000' });
    expect(onMessage).not.toHaveBeenCalled();

    send(valid);
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('ignores JSON null and non-object payloads', () => {
    const onMessage = vi.fn();
    const send = open(onMessage);

    send(null);
    send(42);
    send('text');
    send([valid.msg]);
    expect(onMessage).not.toHaveBeenCalled();
  });
});
