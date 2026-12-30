import { getActiveRegistryMirrors } from '../../../registries/registry-mirrors.js';
import { createContainerFixture } from '../../../test/helpers.js';

const storeMocks = vi.hoisted(() => ({ getContainer: vi.fn() }));
const registryMocks = vi.hoisted(() => ({ getState: vi.fn() }));

vi.mock('../../../store/container.js', () => storeMocks);
vi.mock('../../../registry/index.js', () => registryMocks);

import Docker from './Docker.js';

const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() };
const containerLog = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

let mirrorsSeenByLookup: string[][];

function buildWatcher(configuration: Record<string, unknown>, info: ReturnType<typeof vi.fn>) {
  mirrorsSeenByLookup = [];
  registryMocks.getState.mockReturnValue({
    registry: {
      registry: {
        match: () => true,
        normalizeImage: (image: unknown) => image,
        getTags: vi.fn(async () => {
          mirrorsSeenByLookup.push([...getActiveRegistryMirrors()]);
          return ['1.0.0'];
        }),
      },
    },
  });
  const docker = new Docker();
  (docker as any).log = log;
  (docker as any).configuration = { tag: {}, imgset: {}, ...configuration };
  (docker as any).dockerApi = { info };
  return docker;
}

function lookup(docker: Docker) {
  return docker.findNewVersion(createContainerFixture() as any, containerLog);
}

describe('Docker watcher registry mirrors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMocks.getContainer.mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('reads the daemon mirrors and scopes them to the registry lookup', async () => {
    const info = vi.fn().mockResolvedValue({
      RegistryConfig: { Mirrors: ['https://mirror.example.com/', 'ftp://bad.example.com'] },
    });
    const docker = buildWatcher({}, info);

    await lookup(docker);

    expect(mirrorsSeenByLookup).toEqual([['https://mirror.example.com']]);
    expect(getActiveRegistryMirrors()).toEqual([]);
  });

  test('reads the daemon info once and reuses it for later lookups', async () => {
    const info = vi.fn().mockResolvedValue({
      RegistryConfig: { Mirrors: ['https://mirror.example.com'] },
    });
    const docker = buildWatcher({}, info);

    await lookup(docker);
    await lookup(docker);

    expect(info).toHaveBeenCalledTimes(1);
    expect(mirrorsSeenByLookup).toEqual([
      ['https://mirror.example.com'],
      ['https://mirror.example.com'],
    ]);
  });

  test('re-reads the daemon mirrors after an hour', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
    const info = vi
      .fn()
      .mockResolvedValueOnce({ RegistryConfig: { Mirrors: ['https://old.example.com'] } })
      .mockResolvedValueOnce({ RegistryConfig: { Mirrors: ['https://new.example.com'] } });
    const docker = buildWatcher({}, info);

    await lookup(docker);
    vi.setSystemTime(new Date('2026-12-15T00:59:00Z'));
    await lookup(docker);
    vi.setSystemTime(new Date('2026-12-15T01:01:00Z'));
    await lookup(docker);

    expect(info).toHaveBeenCalledTimes(2);
    expect(mirrorsSeenByLookup).toEqual([
      ['https://old.example.com'],
      ['https://old.example.com'],
      ['https://new.example.com'],
    ]);
  });

  test('registrymirrors=false never reads or uses the mirrors', async () => {
    const info = vi.fn().mockResolvedValue({
      RegistryConfig: { Mirrors: ['https://mirror.example.com'] },
    });
    const docker = buildWatcher({ registrymirrors: false }, info);

    await lookup(docker);

    expect(info).not.toHaveBeenCalled();
    expect(mirrorsSeenByLookup).toEqual([[]]);
  });

  test('a daemon with no mirrors leaves lookups unchanged', async () => {
    const info = vi.fn().mockResolvedValue({ RegistryConfig: { Mirrors: null } });
    const docker = buildWatcher({}, info);

    await lookup(docker);

    expect(mirrorsSeenByLookup).toEqual([[]]);
  });

  test('a failing docker info keeps lookups working and retries after five minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
    const info = vi
      .fn()
      .mockRejectedValueOnce(new Error('daemon unavailable'))
      .mockResolvedValueOnce({ RegistryConfig: { Mirrors: ['https://mirror.example.com'] } });
    const docker = buildWatcher({}, info);

    await lookup(docker);
    vi.setSystemTime(new Date('2026-12-15T00:03:00Z'));
    await lookup(docker);
    vi.setSystemTime(new Date('2026-12-15T00:06:00Z'));
    await lookup(docker);

    expect(info).toHaveBeenCalledTimes(2);
    expect(mirrorsSeenByLookup).toEqual([[], [], ['https://mirror.example.com']]);
  });

  test('never puts mirror credentials in the log', async () => {
    const info = vi.fn().mockResolvedValue({
      RegistryConfig: { Mirrors: ['https://user:hunter2@mirror.example.com/cache'] },
    });
    const docker = buildWatcher({}, info);

    await lookup(docker);

    const logged = JSON.stringify([log.info.mock.calls, log.debug.mock.calls, log.warn.mock.calls]);
    expect(logged).toContain('https://mirror.example.com/cache');
    expect(logged).not.toContain('hunter2');
  });

  test('registrymirrors is a boolean option that defaults to true', () => {
    const docker = new Docker();
    expect(docker.getConfigurationSchema().validate({}).value.registrymirrors).toBe(true);
    expect(
      docker.getConfigurationSchema().validate({ registrymirrors: 'false' }).value.registrymirrors,
    ).toBe(false);
  });
});
