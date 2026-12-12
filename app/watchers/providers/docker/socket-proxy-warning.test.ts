import { SOCKET_PROXY_DOCS_URL, warnIfSocketNotProxied } from './socket-proxy-warning.js';

describe('warnIfSocketNotProxied', () => {
  test('warns once, naming the watcher, the socket, the docs page and the silence option', () => {
    const log = { warn: vi.fn() };

    warnIfSocketNotProxied(
      { name: 'local', socket: '/var/run/docker.sock', proxywarning: true },
      log,
    );

    expect(log.warn).toHaveBeenCalledTimes(1);
    const message = log.warn.mock.calls[0][0] as string;
    expect(message).toContain("Watcher 'local'");
    expect(message).toContain('/var/run/docker.sock');
    expect(message).toContain('socket proxy');
    expect(message).toContain(SOCKET_PROXY_DOCS_URL);
    expect(message).toContain('DD_WATCHER_LOCAL_PROXYWARNING=false');
  });

  test('uppercases the watcher name in the silence option', () => {
    const log = { warn: vi.fn() };

    warnIfSocketNotProxied({ name: 'nas-1', socket: '/run/podman/podman.sock' }, log);

    expect(log.warn.mock.calls[0][0]).toContain('DD_WATCHER_NAS-1_PROXYWARNING=false');
    expect(log.warn.mock.calls[0][0]).toContain('/run/podman/podman.sock');
  });

  test('warns when the option is unset, since the default is on', () => {
    const log = { warn: vi.fn() };

    warnIfSocketNotProxied({ name: 'local', socket: '/var/run/docker.sock' }, log);

    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('stays quiet when PROXYWARNING is false', () => {
    const log = { warn: vi.fn() };

    warnIfSocketNotProxied(
      { name: 'local', socket: '/var/run/docker.sock', proxywarning: false },
      log,
    );

    expect(log.warn).not.toHaveBeenCalled();
  });

  test.each([
    ['http', { host: 'socket-proxy', port: 2375, protocol: 'http' }],
    ['https', { host: 'docker.example.com', port: 2376, protocol: 'https' }],
    ['ssh', { host: 'docker.example.com', port: 22, protocol: 'ssh' }],
    ['no protocol', { host: 'sockguard', port: 2375 }],
  ])('stays quiet for a TCP endpoint (%s), even with the default socket set', (_label, remote) => {
    const log = { warn: vi.fn() };

    warnIfSocketNotProxied(
      { name: 'remote', socket: '/var/run/docker.sock', proxywarning: true, ...remote },
      log,
    );

    expect(log.warn).not.toHaveBeenCalled();
  });
});
