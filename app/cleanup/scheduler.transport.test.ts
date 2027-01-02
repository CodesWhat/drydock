import { once } from 'node:events';
import { createServer } from 'node:http';
import Docker from 'dockerode';
import { makePolicy } from './cleanup.test.helpers.js';
import { init, shutdown } from './scheduler.js';

const { schedule, watchers, policies, audit } = vi.hoisted(() => ({
  schedule: vi.fn(),
  watchers: vi.fn(),
  policies: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('node-cron', () => ({ default: { schedule } }));
vi.mock('./config.js', () => ({ getCleanupPolicies: policies }));
vi.mock('../registry/index.js', () => ({ getState: watchers }));
vi.mock('../api/audit-events.js', () => ({ recordAuditEvent: audit }));
vi.mock('../store/update-operation.js', () => ({ listActiveOperations: () => [] }));
vi.mock('../store/backup.js', () => ({}));

test('a stalled Docker listing is canceled and retried without delaying a second host', async () => {
  let stalled = 0;
  let healthy = 0;
  let closed = 0;
  const server = createServer((req, res) => {
    if (req.headers.host?.startsWith('127.0.0.1') && req.url?.startsWith('/slow/')) {
      stalled++;
      res.on('close', () => {
        closed++;
      });
      return;
    }
    healthy++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const watcher = (name: string) => ({
    type: 'docker',
    name,
    dockerApi: new Docker({
      host: '127.0.0.1',
      port: address.port,
      protocol: 'http',
      version: name,
    }),
  });
  watchers.mockReturnValue({
    watcher: { 'docker.a': watcher('slow'), 'docker.b': watcher('fast') },
  });
  schedule.mockReturnValue({ stop: vi.fn() });
  const policy = makePolicy({ cron: '', thresholdBytes: 100 });
  policy.types.stoppedContainers = true;
  policies.mockReturnValue([policy]);
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  try {
    init();
    const tick = schedule.mock.calls[0][1];
    tick();
    await vi.waitFor(() => expect([stalled, healthy]).toEqual([1, 1]));
    tick();
    await vi.waitFor(() => expect([stalled, healthy]).toEqual([1, 2]));
    deadline.abort();
    await vi.waitFor(() => expect(closed).toBe(1));
    tick();
    await vi.waitFor(() => expect([stalled, healthy]).toEqual([2, 3]));
    shutdown();
    await vi.waitFor(() => expect(closed).toBe(2));
    expect(audit).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
    shutdown();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a stalled prune releases the watcher for updates when Dockerode cancels the request', async () => {
  const { runCleanupOnHost } = await import('./run.js');
  const { dockerHostKey, withDockerHostUpdates } = await import(
    '../updates/docker-host-activity.js'
  );
  let pruning = false;
  let closed = false;
  const server = createServer((req, res) => {
    if (req.url?.includes('/build/prune')) {
      pruning = true;
      res.on('close', () => {
        closed = true;
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ BuildCache: [{ InUse: false, Size: 10 }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const dockerApi = new Docker({ host: '127.0.0.1', port: address.port, protocol: 'http' });
  watchers.mockReturnValue({
    watcher: { 'docker.prune': { type: 'docker', name: 'prune', dockerApi } },
  });
  const { resolvePolicyHosts } = await import('./run.js');
  const policy = makePolicy();
  policy.types.buildCache = true;
  const deadline = new AbortController();
  const original = AbortSignal.timeout;
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => (ms === 300_000 ? deadline.signal : original(ms)));
  try {
    const cleanup = runCleanupOnHost(resolvePolicyHosts(policy)[0], policy, 'manual');
    await vi.waitFor(() => expect(pruning).toBe(true));
    const update = vi.fn(async () => undefined);
    const pending = withDockerHostUpdates([dockerHostKey('prune')], update);
    await new Promise((resolve) => setImmediate(resolve));
    expect(update).not.toHaveBeenCalled();
    deadline.abort();
    await vi.waitFor(() => expect(closed).toBe(true));
    expect((await cleanup).types.buildCache?.errors).toHaveLength(1);
    await pending;
    expect(update).toHaveBeenCalledOnce();
  } finally {
    timeout.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
