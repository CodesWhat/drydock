import { createContainerLogStreamConnection, downloadContainerLogs } from '@/services/logs';

class FakeSocket {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  close = vi.fn();

  emit(payload: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: payload as string }));
  }
}

describe('logs service mutant guards', () => {
  describe('stream frame validation', () => {
    function connect() {
      const socket = new FakeSocket();
      const onMessage = vi.fn();
      createContainerLogStreamConnection({
        containerId: 'c1',
        onMessage,
        webSocketFactory: () => socket as unknown as WebSocket,
        location: { protocol: 'http:', host: 'localhost' } as Location,
      });
      return { socket, onMessage };
    }

    const frame = { type: 'stdout', ts: 't', displayTs: 'd', line: 'hello' };

    it('delivers a well formed stdout and stderr frame', () => {
      const { socket, onMessage } = connect();

      socket.emit(JSON.stringify(frame));
      socket.emit(JSON.stringify({ ...frame, type: 'stderr' }));

      expect(onMessage).toHaveBeenCalledTimes(2);
      expect(onMessage).toHaveBeenNthCalledWith(1, frame);
      expect(onMessage).toHaveBeenNthCalledWith(2, { ...frame, type: 'stderr' });
    });

    it.each([
      ['an unknown stream type', { ...frame, type: 'stdin' }],
      ['a missing stream type', { ts: 't', displayTs: 'd', line: 'hello' }],
      ['a non-string ts', { ...frame, ts: 1 }],
      ['a non-string displayTs', { ...frame, displayTs: 1 }],
      ['a non-string line', { ...frame, line: 1 }],
      ['a null payload', null],
      ['a numeric payload', 5],
    ])('drops a frame with %s', (_name, payload) => {
      const { socket, onMessage } = connect();

      socket.emit(JSON.stringify(payload));

      expect(onMessage).not.toHaveBeenCalled();
    });

    it('drops malformed JSON and non-string messages', () => {
      const { socket, onMessage } = connect();

      socket.emit('{broken');
      socket.emit(42);

      expect(onMessage).not.toHaveBeenCalled();
    });
  });

  describe('downloadContainerLogs query', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(new Blob(['x'])) }),
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('defaults stdout, stderr and tail and omits since', async () => {
      await downloadContainerLogs('c1');

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/containers/c1/logs?stdout=true&stderr=true&tail=100',
        { credentials: 'include', headers: { Accept: 'text/plain' } },
      );
    });

    it('keeps explicit false flags and sends since when set', async () => {
      await downloadContainerLogs('c1', {
        stdout: false,
        stderr: false,
        tail: 5,
        since: '2026-01-01',
      });

      expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
        '/api/v1/containers/c1/logs?stdout=false&stderr=false&tail=5&since=2026-01-01',
      );
    });
  });
});
