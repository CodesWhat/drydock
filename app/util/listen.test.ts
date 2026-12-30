import { type AddressInfo, createServer } from 'node:net';
import { describe, expect, test, vi } from 'vitest';
import { listenOrExit, listenWithErrors } from './listen.js';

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
