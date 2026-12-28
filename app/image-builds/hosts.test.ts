import { pingBuilder } from './docker-api.js';
import { describeHost, detectBuilder, HOST_REASONS, listHostWatchers } from './hosts.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('./docker-api.js', () => ({ DOCKER_REQUEST_MS: 10_000, pingBuilder: vi.fn() }));

const dockerApi = {} as never;

beforeEach(() => {
  vi.mocked(pingBuilder).mockReset().mockResolvedValue('buildkit');
});

describe('build hosts', () => {
  test('lists Docker watchers only, by id', () => {
    const watcher = { type: 'docker', name: 'b' };

    expect(
      listHostWatchers({
        'docker.b': watcher,
        'docker.a': { type: 'docker', name: 'a' },
        'other.x': { type: 'other', name: 'x' },
      }).map((host) => host.id),
    ).toEqual(['docker.a', 'docker.b']);
  });

  test('refreshes auth before pinging and treats Podman as classic', async () => {
    const ensureRemoteAuthHeaders = vi.fn();

    await expect(detectBuilder({ name: 'a', dockerApi, ensureRemoteAuthHeaders })).resolves.toBe(
      'buildkit',
    );
    await expect(detectBuilder({ name: 'a', dockerApi, isPodman: true })).resolves.toBe('classic');
    expect(ensureRemoteAuthHeaders).toHaveBeenCalled();
  });

  test('offers everything on a BuildKit host with a push registry', async () => {
    const host = await describeHost('docker.local', { name: 'local', dockerApi }, true);

    expect(host).toMatchObject({ supported: true, reason: null, builder: 'buildkit', agent: null });
    for (const key of ['inline', 'git', 'privateBases', 'secrets', 'cancel', 'push'] as const) {
      expect(host[key]).toEqual({ supported: true, reason: null });
    }
  });

  test('says why a Podman host cannot do the rest', async () => {
    const host = await describeHost(
      'docker.pod',
      { name: 'pod', dockerApi, isPodman: true },
      false,
    );

    expect(host.builder).toBe('classic');
    expect(host.git).toEqual({ supported: false, reason: HOST_REASONS.git });
    expect(host.privateBases.reason).toBe(HOST_REASONS.privateBases);
    expect(host.secrets.reason).toBe(HOST_REASONS.secrets);
    expect(host.cancel.reason).toBe(HOST_REASONS.cancel);
    expect(host.push.reason).toBe(HOST_REASONS.push);
  });

  test.each([
    ['an agent host', { name: 'e', agent: 'edge', dockerApi }, HOST_REASONS.agent],
    ['a host with no Docker client', { name: 'e' }, HOST_REASONS.agent],
  ])('does not support %s', async (_name, watcher, reason) => {
    const host = await describeHost('x', watcher, true);

    expect(host).toMatchObject({ supported: false, reason, builder: null });
    expect(host.inline.reason).toBe(reason);
    expect(pingBuilder).not.toHaveBeenCalled();
  });

  test('does not support a host that does not answer', async () => {
    vi.mocked(pingBuilder).mockRejectedValue(new Error('down'));

    await expect(describeHost('x', { name: 'e', dockerApi }, true)).resolves.toMatchObject({
      supported: false,
      reason: HOST_REASONS.unreachable,
    });
  });
});
