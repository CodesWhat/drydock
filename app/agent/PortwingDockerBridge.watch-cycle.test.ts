// Drives a real DockerWatcher through the real AgentWatcher -> loopback
// PortwingDockerBridge -> real Dockerode path, with only the agent's
// requestDockerApi stubbed. The route allowlist (app/docker/api-surface.ts) is
// built from a textual scan of Drydock's explicit Dockerode call sites, so this
// is the check for requests Dockerode or docker-modem make that the scan can't
// see. Every request the controller makes must reach the agent, and none may
// come back 403.
import type Dockerode from 'dockerode';
import { matchDockerApiRequest } from '../docker/api-surface.js';
import AgentWatcher from './components/AgentWatcher.js';
import * as manager from './manager.js';

vi.mock('node-cron', () => ({
  default: { schedule: vi.fn(() => ({ stop: vi.fn() })) },
}));
vi.mock('../event/index.js');
vi.mock('../store/container.js');
vi.mock('../registry/index.js');
vi.mock('../prometheus/watcher.js');
vi.mock('../release-notes/index.js');
vi.mock('./manager.js', () => ({ getAgent: vi.fn() }));

import * as mockPrometheus from '../prometheus/watcher.js';
import * as registry from '../registry/index.js';
import * as storeContainer from '../store/container.js';

const CONTAINER_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const IMAGE_ID = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';

interface RecordedRequest {
  method: string;
  target: string;
}

function json(body: unknown, statusCode = 200) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(body)),
  };
}

function route(method: string, target: string) {
  const [rawPath] = target.split('?');
  const path = rawPath.replace(/^\/v\d+\.\d+(?=\/)/, '');
  if (method === 'GET' && path === '/containers/json') {
    return json([
      {
        Id: CONTAINER_ID,
        Names: ['/web'],
        Image: 'ghcr.io/example/web:1.2.3',
        ImageID: IMAGE_ID,
        Command: 'run',
        Created: 1700000000,
        Ports: [],
        Labels: { 'dd.watch': 'true' },
        State: 'running',
        Status: 'Up 1 hour',
        HostConfig: { NetworkMode: 'default' },
        NetworkSettings: { Networks: {} },
        Mounts: [],
      },
    ]);
  }
  if (method === 'GET' && path === `/containers/${CONTAINER_ID}/json`) {
    return json({
      Id: CONTAINER_ID,
      Name: '/web',
      State: { Running: true, Status: 'running' },
      Config: {
        Image: 'ghcr.io/example/web:1.2.3',
        Labels: { 'dd.watch': 'true' },
        Env: [],
      },
      HostConfig: { NetworkMode: 'default' },
      NetworkSettings: { Networks: {} },
      Mounts: [],
    });
  }
  if (method === 'GET' && /^\/images\/.+\/json$/.test(path)) {
    return json({
      Id: IMAGE_ID,
      RepoTags: ['ghcr.io/example/web:1.2.3'],
      RepoDigests: [
        'ghcr.io/example/web@sha256:2222222222222222222222222222222222222222222222222222222222222222',
      ],
      Architecture: 'amd64',
      Os: 'linux',
      Created: '2024-01-01T00:00:00Z',
      Config: { Labels: {} },
    });
  }
  if (method === 'GET' && path === '/info') {
    return json({
      ID: 'engine',
      Name: 'nas',
      OperatingSystem: 'Linux',
      Swarm: { LocalNodeState: 'inactive' },
    });
  }
  if (method === 'GET' && path === '/version') {
    return json({ Version: '27.0.0', ApiVersion: '1.46', Components: [{ Name: 'Engine' }] });
  }
  if (method === 'GET' && path === '/events') {
    return {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(
        `${JSON.stringify({ Type: 'container', Action: 'start', id: CONTAINER_ID, Actor: { ID: CONTAINER_ID } })}\n`,
      ),
    };
  }
  return json({ message: `unexpected ${method} ${target}` }, 404);
}

describe('PortwingDockerBridge watch cycle (real Dockerode, real DockerWatcher)', () => {
  let recorded: RecordedRequest[];
  let watcher: AgentWatcher;

  beforeEach(async () => {
    vi.clearAllMocks();
    recorded = [];
    const client = {
      isConnected: true,
      requestDockerApi: vi.fn(async (method: string, target: string) => {
        recorded.push({ method, target });
        return route(method, target);
      }),
    };
    vi.mocked(manager.getAgent).mockReturnValue(client as never);

    vi.mocked(storeContainer.getContainers).mockReturnValue([]);
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([]);
    vi.mocked(storeContainer.getContainer).mockReturnValue(undefined);
    vi.mocked(storeContainer.insertContainer).mockImplementation((c) => c);
    vi.mocked(storeContainer.updateContainer).mockImplementation((c) => c);
    vi.mocked(registry.getState).mockReturnValue({ registry: {} } as never);
    const gauge = { set: vi.fn() };
    const counter = { labels: vi.fn().mockReturnValue({ inc: vi.fn() }) };
    vi.mocked(mockPrometheus.getWatchContainerGauge).mockReturnValue(gauge as never);
    vi.mocked(mockPrometheus.getMaintenanceSkipCounter).mockReturnValue(counter as never);
    vi.mocked(mockPrometheus.getLoggerInitFailureCounter).mockReturnValue(counter as never);

    watcher = new AgentWatcher();
    await watcher.register(
      'watcher',
      'docker',
      'portwing-cycle',
      { transport: 'docker-api', execution: 'controller', events: 'portwing' },
      'remote-agent',
    );
  });

  afterEach(async () => {
    await watcher.deregisterComponent();
  });

  test('a full watch cycle never hits a denied route', async () => {
    const denied: string[] = [];
    const delegateApi = watcher.dockerApi as unknown as {
      modem: {
        dial: (options: { method: string; path: string }, cb: (err: unknown) => void) => void;
      };
    };
    const originalDial = delegateApi.modem.dial.bind(delegateApi.modem);
    delegateApi.modem.dial = (options, cb) =>
      originalDial(options, (err: unknown, ...rest: unknown[]) => {
        if ((err as { statusCode?: number } | null)?.statusCode === 403) {
          denied.push(`${options.method} ${options.path}`);
        }
        (cb as (...args: unknown[]) => void)(err, ...rest);
      });

    // Newly discovered containers wait out a settle window before a scan
    // reports them; zero it so one watch() covers the whole inspect path.
    const delegate = (
      watcher as unknown as { controllerWatcher: { configuration: { discoverysettlems: number } } }
    ).controllerWatcher;
    delegate.configuration.discoverysettlems = 0;
    const registrationRequests = [...recorded];
    recorded.length = 0;

    const reports = await watcher.watch();

    expect(denied).toEqual([]);
    expect(reports.length).toBeGreaterThan(0);
    const paths = recorded.map((request) => `${request.method} ${request.target.split('?')[0]}`);
    expect([...new Set(paths)].sort()).toEqual([
      `GET /containers/${CONTAINER_ID}/json`,
      'GET /containers/json',
      `GET /images/${IMAGE_ID}/json`,
    ]);
    // Registration seeds the container ids, probes the engine and reads the
    // daemon's registry mirrors before any scan.
    expect(
      [...new Set(registrationRequests.map((r) => `${r.method} ${r.target.split('?')[0]}`))].sort(),
    ).toEqual(['GET /containers/json', 'GET /info', 'GET /version']);
    for (const request of recorded) {
      expect(
        matchDockerApiRequest(request.method, request.target).allowed,
        `${request.method} ${request.target}`,
      ).toBe(true);
    }
  });

  test('events, info, version and ping-free negotiation go through filtered and unversioned', async () => {
    const api = watcher.dockerApi as unknown as Dockerode;
    recorded.length = 0;
    await api.info();
    await api.version();
    const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
      api.getEvents(
        { filters: { type: ['container'], event: ['start', 'die'] }, since: 1 },
        (err, s) => (err ? reject(err) : resolve(s as NodeJS.ReadableStream)),
      );
    });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Buffer));
    }
    expect(Buffer.concat(chunks).toString()).toContain('"Action":"start"');

    // The volume browser helper reaper looks for Drydock's own container when the watcher
    // schedules its scans, with one inspect of that container. It can land after the
    // recording was cleared above, so leave that call out of what this test is about.
    const reaperSelfInspect = /^\/containers\/[^/]+\/json$/;
    const targets = recorded
      .map((request) => request.target.split('?')[0])
      .filter((target) => !reaperSelfInspect.test(target));
    expect(targets).toEqual(['/info', '/version', '/events']);
  });

  test('dockerode ping is the one implicit request outside the allowlist', () => {
    // Drydock never calls ping(); the bridge refuses it, which is intended.
    expect(matchDockerApiRequest('GET', '/_ping').allowed).toBe(false);
  });
});
