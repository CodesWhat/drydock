import fs from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { mockLog, mockConfiguration } = vi.hoisted(() => ({
  mockLog: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  mockConfiguration: { port: 0, tls: {} as Record<string, unknown>, cors: {} },
}));

vi.mock('../../log/index.js', () => ({ default: { child: () => mockLog } }));
vi.mock('../../configuration/index.js', () => ({
  getServerConfiguration: () => mockConfiguration,
}));
vi.mock('../../registry/index.js', () => ({ getState: () => ({}) }));
vi.mock('./container.js', () => ({
  getContainers: vi.fn(),
  getContainerLogs: vi.fn(),
  getContainerEnv: vi.fn(),
  deleteContainer: vi.fn(),
}));
vi.mock('./watcher.js', () => ({
  getWatcher: vi.fn(),
  getWatchers: vi.fn(),
  watchWatcher: vi.fn(),
  watchContainer: vi.fn(),
}));
vi.mock('./watcher-inventory.js', () => ({ refreshWatcherInventory: vi.fn() }));
vi.mock('./trigger.js', () => ({
  getTriggers: vi.fn(),
  runTrigger: vi.fn(),
  runTriggerBatch: vi.fn(),
}));
vi.mock('./operation.js', () => ({ getOperation: vi.fn() }));
vi.mock('./event.js', () => ({ initEvents: vi.fn(), subscribeEvents: vi.fn() }));
vi.mock('../../log/buffer.js', () => ({ getEntries: vi.fn() }));

import { init } from './index.js';

describe('Agent API on a port already in use', () => {
  const originalEnv = { ...process.env };
  let holder: Server;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.DD_AGENT_SECRET = 'secret';
    holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, resolve));
    mockConfiguration.port = (holder.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((resolve) => holder.close(resolve));
    process.env = { ...originalEnv };
  });

  test.each([
    ['HTTP', { enabled: false }],
    ['HTTPS', { enabled: true, key: '/tls.key', cert: '/tls.cert' }],
  ])('logs the port and exits non-zero over %s', async (protocol, tls) => {
    mockConfiguration.tls = tls;
    vi.spyOn(fs, 'readFileSync').mockReturnValue('');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    void init();

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 2000 });
    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringContaining(`cannot listen on port ${mockConfiguration.port} (${protocol})`),
    );
    expect(mockLog.info).not.toHaveBeenCalledWith(expect.stringContaining('listening on port'));
  });
});
