import { type AddressInfo, createServer } from 'node:net';
import { describe, expect, test, vi } from 'vitest';
import { listenOrExit, listenWithErrors } from './listen.js';

describe('listenOrExit', () => {
  test.each(['drained', 'blocked'])('exits once the log pipe is %s', async (pipe) => {
    vi.useFakeTimers();
    const log = { info: vi.fn(), error: vi.fn() };
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const write = process.stdout.write.bind(process.stdout);
    let drained: (() => void) | undefined;
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk, callback) => {
      if (chunk === '' && typeof callback === 'function') {
        drained = callback;
        return false;
      }
      return write(chunk, callback);
    });
    try {
      listenOrExit({ log, label: 'Server', port: 1234, protocol: 'HTTP' }, (done) =>
        done(new Error('address in use')),
      );

      expect(log.error).toHaveBeenCalledWith(
        'Server cannot listen on port 1234 (HTTP): address in use',
      );
      expect(drained).toBeDefined();
      expect(exit).not.toHaveBeenCalled();
      if (pipe === 'drained') {
        drained?.();
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.advanceTimersByTimeAsync(249);
        expect(exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        drained?.();
      }
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stdout.mockRestore();
      exit.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('listenWithErrors', () => {
  test('settles listening and leaves later server errors to their usual handling', async () => {
    const log = { info: vi.fn(), error: vi.fn() };
    const server = createServer();

    await listenOrExit({ log, label: 'Server', port: 0, protocol: 'HTTPS' }, (done) =>
      listenWithErrors(server, 0, done),
    ).listening;

    expect((server.address() as AddressInfo).port).toBeGreaterThan(0);
    expect(server.listenerCount('error')).toBe(0);
    expect(log.info).toHaveBeenCalledWith('Server listening on port 0 (HTTPS)');
    await new Promise((resolve) => server.close(resolve));
  });
});
