import { effectScope } from 'vue';
import { useSystemLogStream } from '@/composables/useSystemLogStream';
import { createSystemLogStreamConnection, type SystemLogEntry } from '@/services/system-log-stream';

vi.mock('@/services/system-log-stream', () => ({
  createSystemLogStreamConnection: vi.fn(),
}));

const create = vi.mocked(createSystemLogStreamConnection);

function entry(msg: string): SystemLogEntry {
  return {
    timestamp: 1,
    displayTimestamp: '08:00:00.000',
    level: 'info',
    component: 'drydock',
    msg,
  };
}

describe('useSystemLogStream mutants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    create.mockImplementation(
      () =>
        ({
          update: vi.fn(),
          pause: vi.fn(),
          resume: vi.fn(),
          close: vi.fn(),
          isPaused: () => false,
        }) as never,
    );
  });

  it('connects without any options', () => {
    const scope = effectScope();
    scope.run(() => {
      const { connect } = useSystemLogStream();

      expect(() => connect()).not.toThrow();

      const options = create.mock.calls[0][0];
      expect(options.webSocketFactory).toBeUndefined();
      expect(options.location).toBeUndefined();
    });
    scope.stop();
  });

  it('drops the oldest entry as soon as the buffer overflows', () => {
    const scope = effectScope();
    scope.run(() => {
      const { connect, entries } = useSystemLogStream();
      connect();
      const onMessage = create.mock.calls[0][0].onMessage;

      for (let i = 0; i < 2000; i++) {
        onMessage(entry(`m${i}`));
      }
      expect(entries.value).toHaveLength(2000);
      expect(entries.value[0].msg).toBe('m0');

      onMessage(entry('m2000'));

      expect(entries.value).toHaveLength(2000);
      expect(entries.value[0].msg).toBe('m1');
      expect(entries.value[1999].msg).toBe('m2000');
    });
    scope.stop();
  });

  it('appends to the same buffer while it is below the cap', () => {
    const scope = effectScope();
    scope.run(() => {
      const { connect, entries } = useSystemLogStream();
      connect();
      const onMessage = create.mock.calls[0][0].onMessage;
      onMessage(entry('first'));
      const buffer = entries.value;

      onMessage(entry('second'));

      expect(entries.value).toBe(buffer);
      expect(buffer.map((e) => e.msg)).toEqual(['first', 'second']);
    });
    scope.stop();
  });
});
