import { beforeEach, describe, expect, test, vi } from 'vitest';
import log from '../../../log/index.js';
import type { Container } from '../../../model/container.js';
import {
  filterPendingDiscoveries,
  filterRecreatedContainerAliases,
  getDockerWatcherRegistryId,
  getDockerWatcherSourceKey,
  getMatchingImgsetConfiguration,
  getPendingDiscoverySettleDelayMs,
  pruneOldContainers,
  resolveContainerDependsOn,
} from './container-init.js';

vi.mock('../../../log/index.js', () => ({
  default: {
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

const mockStoreContainer = vi.hoisted(() => ({
  deleteContainer: vi.fn(),
  updateContainer: vi.fn(),
}));

vi.mock('../../../store/container.js', () => mockStoreContainer);

vi.mock('../../../prometheus/compatibility.js', () => ({
  recordLegacyInput: vi.fn(),
}));

vi.mock('../../../registry/index.js', () => ({
  getState: vi.fn(() => ({ trigger: {} })),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

const ID_A = 'aaaaaaaaaaaa00000000000000000000000000000000000000000000000000aa';
const ID_C = 'cccccccccccc00000000000000000000000000000000000000000000000000cc';

describe('pruneOldContainers name matching', () => {
  test('an unnamed new container never replaces an unnamed stale record', async () => {
    const api = {
      getContainer: vi.fn(() => ({ inspect: async () => ({ State: { Status: 'exited' } }) })),
    };

    await pruneOldContainers(
      [{ id: 'n1', name: '' } as Container],
      [{ id: 's1', name: '' } as Container],
      api,
    );

    expect(mockStoreContainer.deleteContainer).not.toHaveBeenCalled();
    expect(mockStoreContainer.updateContainer).toHaveBeenCalledWith({
      id: 's1',
      name: '',
      status: 'exited',
    });
  });

  test('a stale record with a non-string name falls through to the inspect path', async () => {
    const api = {
      getContainer: vi.fn(() => ({ inspect: async () => ({ State: { Status: 'exited' } }) })),
    };

    await pruneOldContainers(
      [{ id: 'n1', name: 'web' } as Container],
      [{ id: 's1', name: 42 } as unknown as Container],
      api,
    );

    expect(mockStoreContainer.deleteContainer).not.toHaveBeenCalled();
    expect(mockStoreContainer.updateContainer).toHaveBeenCalledTimes(1);
  });

  test('force-removes and scope-checks by container id', async () => {
    const api = {
      getContainer: vi.fn(() => ({ inspect: async () => ({ State: { Status: 'exited' } }) })),
    };

    await pruneOldContainers(
      [],
      [{ id: 's1', name: 'a' } as Container, { id: 's2', name: 'b' } as Container],
      api,
      {
        forceRemoveContainerIds: new Set(['s1']),
        stillInWatchScopeContainerIds: new Set(['s2']),
      },
    );

    expect(mockStoreContainer.deleteContainer).toHaveBeenCalledTimes(1);
    expect(mockStoreContainer.deleteContainer).toHaveBeenCalledWith('s1');
    expect(mockStoreContainer.updateContainer).toHaveBeenCalledWith({
      id: 's2',
      name: 'b',
      status: 'exited',
    });
  });
});

describe('watcher source key and registry id normalization', () => {
  test('a blank host, protocol, socket or agent falls back to the defaults', () => {
    expect(getDockerWatcherSourceKey({ agent: '  ', configuration: { host: '   ' } })).toBe(
      'agent:|socket:/var/run/docker.sock',
    );
    expect(
      getDockerWatcherSourceKey({ configuration: { host: 'Docker.Local', protocol: '  ' } }),
    ).toBe('agent:|tcp:http://docker.local:2375');
    expect(getDockerWatcherSourceKey({ configuration: { socket: '  ' } })).toBe(
      'agent:|socket:/var/run/docker.sock',
    );
  });

  test('a port that is not a positive finite number falls back to 2375', () => {
    const key = (port: unknown) =>
      getDockerWatcherSourceKey({ configuration: { host: 'h', port: port as number } });
    expect(key('8080')).toBe('agent:|tcp:http://h:2375');
    expect(key(0)).toBe('agent:|tcp:http://h:2375');
    expect(key(Number.POSITIVE_INFINITY)).toBe('agent:|tcp:http://h:2375');
    expect(key(2376.9)).toBe('agent:|tcp:http://h:2376');
  });

  test('registry ids ignore a blank watcher name or agent', () => {
    expect(getDockerWatcherRegistryId('   ')).toBe('');
    expect(getDockerWatcherRegistryId('local', '  ')).toBe('docker.local');
    expect(getDockerWatcherRegistryId('local', ' agent1 ')).toBe('agent1.docker.local');
  });
});

describe('recreated alias detection edge cases', () => {
  const OLD_CREATED = '2000-01-01T00:00:00.000Z';

  test('a container with no Names does not register a phantom name', () => {
    const phantom = { Id: ID_C };
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_Stryker was here'], Created: OLD_CREATED };

    const result = filterRecreatedContainerAliases([phantom, alias], []);

    expect(result.decisions.find((d) => d.containerId === ID_A)?.reason).toBe(
      'alias-allowed-no-collision',
    );
  });

  test('a non-string entry in Names does not register a phantom name', () => {
    const odd = { Id: ID_C, Names: [42, '/plain'] } as any;
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_Stryker was here!'], Created: OLD_CREATED };

    const result = filterRecreatedContainerAliases([odd, alias], []);

    expect(result.decisions.find((d) => d.containerId === ID_A)?.reason).toBe(
      'alias-allowed-no-collision',
    );
  });

  test('a sibling with the base name still blocks the alias', () => {
    const sibling = { Id: ID_C, Names: ['/termix'] };
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'], Created: OLD_CREATED };

    const result = filterRecreatedContainerAliases([sibling, alias], []);

    expect(result.skippedContainerIds.has(ID_A)).toBe(true);
  });

  test('a Created string padded with whitespace is still read', () => {
    const createdIso = new Date(Date.now() - 1000).toISOString();
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'], Created: `  ${createdIso}  ` };

    const result = filterRecreatedContainerAliases([alias], []);

    expect(result.decisions[0].reason).toBe('fresh-recreated-alias');
  });

  test('an alias with an undefined Created time is not fresh', () => {
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'] };

    const result = filterRecreatedContainerAliases([alias], []);

    expect(result.decisions[0].reason).toBe('alias-allowed-no-collision');
  });

  test('store records with a missing or empty name never block an alias', () => {
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'], Created: OLD_CREATED };

    const result = filterRecreatedContainerAliases(
      [alias],
      [{ id: 's1' } as Container, { id: 's2', name: '' } as Container],
    );

    expect(result.decisions[0].reason).toBe('alias-allowed-no-collision');
  });

  test('an alias with an empty Names list is not treated as current', () => {
    const alias = { Id: ID_A, Names: [], Created: OLD_CREATED };

    const result = filterRecreatedContainerAliases([alias], []);

    expect(result.decisions[0].reason).toBe('not-recreated-alias');
  });
});

describe('pending discovery', () => {
  test('a store record without an id never bypasses settling', () => {
    const pendingDiscoveries = new Map();
    const result = filterPendingDiscoveries(
      [{ Id: ID_A, Names: ['/web'] }],
      [{ name: 'web' } as Container, { id: '' } as Container],
      { settleMs: 1000, pendingDiscoveries, nowMs: 10 },
    );

    expect(result.containersToWatch).toEqual([]);
    expect(result.pendingContainerIds.has(ID_A)).toBe(true);
  });

  test('the settle delay follows the earliest pending entry whatever the insert order', () => {
    const entry = (firstSeenAtMs: number) => ({ firstSeenAtMs, name: 'x' });
    const watcher = (entries: Array<[string, ReturnType<typeof entry>]>) =>
      ({
        configuration: { discoverysettlems: 1000 },
        pendingDiscoveries: new Map(entries),
      }) as any;

    expect(
      getPendingDiscoverySettleDelayMs(
        watcher([
          ['a', entry(300)],
          ['b', entry(100)],
        ]),
        500,
      ),
    ).toBe(600);
    expect(
      getPendingDiscoverySettleDelayMs(
        watcher([
          ['a', entry(100)],
          ['b', entry(300)],
        ]),
        500,
      ),
    ).toBe(600);
    expect(getPendingDiscoverySettleDelayMs(watcher([]), 500)).toBeUndefined();
  });
});

describe('resolveContainerDependsOn', () => {
  test('keeps the label action when compose detection is switched off', async () => {
    const resolveComposeDependsOn = vi.fn();

    const result = await resolveContainerDependsOn({ 'dd.depends_on.action': 'restart' }, 'web', {
      detectComposeDependencies: false,
      resolveComposeDependsOn,
    });

    expect(result).toEqual({ dependsOnAction: 'restart' });
    expect(resolveComposeDependsOn).not.toHaveBeenCalled();
  });

  test('forwards compose debug output to the logger by default', async () => {
    const resolveComposeDependsOn = vi.fn(async (_container, composeOptions) => {
      composeOptions?.debug?.('compose debug line');
      return { dependsOn: [], warnings: [] };
    });

    await resolveContainerDependsOn({}, 'web', { resolveComposeDependsOn });

    expect(log.debug).toHaveBeenCalledWith('compose debug line');
  });
});

describe('getMatchingImgsetConfiguration ordering', () => {
  const parsed = { path: 'library/nginx', domain: 'docker.io' };

  test('skips an imgset with no image pattern', () => {
    expect(
      getMatchingImgsetConfiguration(parsed, {
        empty: { display: { name: 'x' } },
        blank: { image: '  ' },
      }),
    ).toBeUndefined();
  });

  test('prefers the more specific pattern in either order', () => {
    const specific = { image: 'docker.io/library/nginx' };
    const loose = { image: 'nginx' };
    expect(getMatchingImgsetConfiguration(parsed, { loose, specific })?.name).toBe('specific');
    expect(getMatchingImgsetConfiguration(parsed, { specific, loose })?.name).toBe('specific');
  });

  test('breaks a specificity tie by imgset name', () => {
    const cfg = { image: 'nginx' };
    expect(getMatchingImgsetConfiguration(parsed, { b: cfg, a: cfg })?.name).toBe('a');
    expect(getMatchingImgsetConfiguration(parsed, { a: cfg, b: cfg })?.name).toBe('a');
  });

  test('keeps the first imgset when two names compare equal', () => {
    const cfg = { image: 'nginx' };
    const composed = 'café';
    const decomposed = 'café';
    expect(composed.localeCompare(decomposed)).toBe(0);
    expect(
      getMatchingImgsetConfiguration(parsed, { [composed]: cfg, [decomposed]: cfg })?.name,
    ).toBe(composed);
  });

  test('ignores a non-object imgset configuration', () => {
    expect(getMatchingImgsetConfiguration(parsed, 'nginx' as any)).toBeUndefined();
    expect(getMatchingImgsetConfiguration(parsed, 42 as any)).toBeUndefined();
  });
});
