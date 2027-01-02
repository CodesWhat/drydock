import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Container } from '../../../model/container.js';
import {
  filterPendingDiscoveries,
  filterRecreatedContainerAliases,
  getDockerWatcherSourceKey,
  getMatchingImgsetConfiguration,
  getSettledContainersToWatch,
  pruneOldContainers,
  resolveDependsOnFromLabels,
  resolveEffectiveContainerTagPolicy,
  resolveTriggerLabelOverrides,
  warnTriggerCategoryScopeChangeIfNeeded,
} from './container-init.js';

vi.mock('../../../log/index.js', () => ({
  default: {
    warn: vi.fn(),
    error: vi.fn(),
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

const mockGetActiveOperation = vi.hoisted(() => vi.fn());

vi.mock('../../../store/update-operation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../store/update-operation.js')>()),
  getActiveOperationByContainerId: mockGetActiveOperation,
}));

vi.mock('../../../prometheus/compatibility.js', () => ({
  recordLegacyInput: vi.fn(),
}));

const mockGetState = vi.hoisted(() => vi.fn(() => ({ trigger: {} })));

vi.mock('../../../registry/index.js', () => ({
  getState: mockGetState,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockGetState.mockReturnValue({ trigger: {} });
  mockGetActiveOperation.mockReset();
});

const ID_A = 'aaaaaaaaaaaa00000000000000000000000000000000000000000000000000aa';
const ID_B = 'bbbbbbbbbbbb00000000000000000000000000000000000000000000000000bb';

describe('trigger label resolution', () => {
  test('names the include replacement labels in the legacy dd.trigger.include warning', () => {
    const warn = vi.fn();

    resolveTriggerLabelOverrides(
      { 'dd.trigger.include': 'x' },
      {},
      { warn, warnedLegacyTriggerLabels: new Set() },
    );

    expect(warn).toHaveBeenCalledWith(
      'Legacy Docker label "dd.trigger.include" was removed in v1.7.0 and no longer affects trigger routing. Set "dd.action.include" or "dd.notification.include" instead.',
    );
  });

  test('names the exclude replacement labels in the legacy dd.trigger.exclude warning', () => {
    const warn = vi.fn();

    resolveTriggerLabelOverrides(
      { 'dd.trigger.exclude': 'x' },
      {},
      { warn, warnedLegacyTriggerLabels: new Set() },
    );

    expect(warn).toHaveBeenCalledWith(
      'Legacy Docker label "dd.trigger.exclude" was removed in v1.7.0 and no longer affects trigger routing. Set "dd.action.exclude" or "dd.notification.exclude" instead.',
    );
  });

  test('reuses already-resolved overrides instead of reading the labels again', () => {
    const warn = vi.fn();

    const resolved = resolveTriggerLabelOverrides(
      { 'dd.action.include': 'from-label', 'dd.trigger.exclude': 'legacy' },
      {
        actionTriggerInclude: 'a-in',
        notificationTriggerInclude: 'n-in',
        triggerInclude: 'm-in',
        actionTriggerExclude: 'a-ex',
        notificationTriggerExclude: undefined,
        triggerExclude: 'm-ex',
      },
      { warn, warnedLegacyTriggerLabels: new Set() },
    );

    expect(resolved).toEqual({
      actionTriggerInclude: 'a-in',
      notificationTriggerInclude: 'n-in',
      triggerInclude: 'm-in',
      actionTriggerExclude: 'a-ex',
      notificationTriggerExclude: undefined,
      triggerExclude: 'm-ex',
      actionTriggerAuto: undefined,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  test('warns about a lone category label when any configured trigger belongs to the other category', () => {
    mockGetState.mockReturnValue({
      trigger: {
        slack: { type: 'slack' },
        docker: { type: 'docker' },
      },
    } as any);
    const warn = vi.fn();

    warnTriggerCategoryScopeChangeIfNeeded(
      'web',
      { actionTriggerInclude: 'x' },
      { warn, warnedContainerNames: new Set() },
    );

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Container "web" sets "dd.action.include" but not "dd.notification.include". As of v1.6 this label no longer filters notification triggers. Set "dd.notification.include" to restore the previous filtering.',
    );
  });
});

describe('pruneOldContainers', () => {
  function createApi(inspect: () => Promise<unknown>) {
    return { getContainer: vi.fn(() => ({ inspect })) } as any;
  }

  test('ignores new containers without a usable name when matching replaced records', async () => {
    const api = createApi(async () => ({ State: { Status: 'running' } }));

    await pruneOldContainers(
      [
        { id: 'n1' } as Container,
        { id: 'n2', name: '' } as Container,
        { id: 'n3', name: 42 } as unknown as Container,
      ],
      [{ id: 's1', name: 'web' } as Container],
      api,
    );

    expect(mockStoreContainer.deleteContainer).not.toHaveBeenCalled();
    expect(mockStoreContainer.updateContainer).toHaveBeenCalledWith({
      id: 's1',
      name: 'web',
      status: 'running',
    });
  });

  test('removes a stale record when a new container has taken its canonical name', async () => {
    const api = createApi(async () => ({ State: { Status: 'running' } }));

    await pruneOldContainers(
      [{ id: 'n1', name: 'web' } as Container],
      [{ id: 's1', name: '8bf70beac570_web' } as Container],
      api,
    );

    expect(mockStoreContainer.deleteContainer).toHaveBeenCalledTimes(1);
    expect(mockStoreContainer.deleteContainer).toHaveBeenCalledWith('s1', {
      replacementExpected: true,
    });
    expect(api.getContainer).not.toHaveBeenCalled();
  });

  test('keeps a stale record that has no name when new containers exist', async () => {
    const api = createApi(async () => ({ State: { Status: 'exited' } }));

    await pruneOldContainers(
      [{ id: 'n1', name: 'web' } as Container],
      [{ id: 's1' } as Container],
      api,
    );

    expect(mockStoreContainer.deleteContainer).not.toHaveBeenCalled();
    expect(mockStoreContainer.updateContainer).toHaveBeenCalledWith({ id: 's1', status: 'exited' });
  });

  test('leaves a surviving record alone when inspect has no state', async () => {
    const api = createApi(async () => ({}));

    await pruneOldContainers([], [{ id: 's1', name: 'web' } as Container], api);

    expect(mockStoreContainer.deleteContainer).not.toHaveBeenCalled();
    expect(mockStoreContainer.updateContainer).not.toHaveBeenCalled();
  });

  test('leaves a surviving record alone when inspect returns nothing', async () => {
    const api = createApi(async () => undefined);

    await pruneOldContainers([], [{ id: 's1', name: 'web' } as Container], api);

    expect(mockStoreContainer.deleteContainer).not.toHaveBeenCalled();
    expect(mockStoreContainer.updateContainer).not.toHaveBeenCalled();
  });

  test('does not rewrite the status when inspect reports an empty one', async () => {
    const api = createApi(async () => ({ State: { Status: '' } }));

    await pruneOldContainers([], [{ id: 's1', name: 'web' } as Container], api);

    expect(mockStoreContainer.updateContainer).not.toHaveBeenCalled();
  });

  test.each(['in-progress', 'queued'] as const)(
    'a %s update controls whether a missing container keeps its record',
    async (status) => {
      const stale = { id: 's1', name: 'web', agent: 'remote' } as Container;
      const diagnostics: { enrichmentErrors: number; retainedContainers?: Container[] } = {
        enrichmentErrors: 0,
      };
      mockGetActiveOperation.mockReturnValue({ status });
      const api = createApi(async () => {
        throw new Error('No such container: s1');
      });

      await pruneOldContainers([], [stale], api, { diagnostics });

      expect(mockGetActiveOperation).toHaveBeenCalledExactlyOnceWith('s1', { agent: 'remote' });
      if (status === 'in-progress') {
        expect(diagnostics).toEqual({ enrichmentErrors: 0, retainedContainers: [stale] });
        expect(mockStoreContainer.deleteContainer).not.toHaveBeenCalled();
      } else {
        expect(diagnostics).toEqual({ enrichmentErrors: 0 });
        expect(mockStoreContainer.deleteContainer).toHaveBeenCalledExactlyOnceWith('s1', {
          retainLifecycle: true,
        });
      }
      expect(mockStoreContainer.updateContainer).not.toHaveBeenCalled();
    },
  );

  test('deletes a missing record and retains its lifecycle', async () => {
    const api = createApi(async () => {
      throw new Error('no such container');
    });

    await pruneOldContainers([], [{ id: 's1', name: 'web' } as Container], api);

    expect(mockStoreContainer.deleteContainer).toHaveBeenCalledWith('s1', {
      retainLifecycle: true,
    });
  });
});

describe('watcher source key', () => {
  const watcher = (configuration: Record<string, unknown>) => ({ configuration }) as any;

  test('falls back to the default port when the configured port is not finite', () => {
    expect(getDockerWatcherSourceKey(watcher({ host: 'Docker.Local', port: Infinity }))).toBe(
      'agent:|tcp:http://docker.local:2375',
    );
  });

  test('falls back to the default socket when the watcher has no configuration', () => {
    expect(getDockerWatcherSourceKey({ agent: 'edge' } as any)).toBe(
      'agent:edge|socket:/var/run/docker.sock',
    );
  });

  test('keeps a finite configured port and lowercases the protocol', () => {
    expect(
      getDockerWatcherSourceKey(watcher({ host: 'docker.local', port: 2376, protocol: 'HTTPS' })),
    ).toBe('agent:|tcp:https://docker.local:2376');
  });
});

describe('filterRecreatedContainerAliases', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('only an alias prefix at the start of the name marks a recreated container', () => {
    const container = { Id: ID_A, Names: ['/zzaaaaaaaaaaaa_termix'] };
    const sibling = { Id: ID_B, Names: ['/termix'] };

    const result = filterRecreatedContainerAliases([container, sibling], []);

    expect(result.skippedContainerIds.size).toBe(0);
    expect(result.decisions.map((decision) => decision.reason)).toEqual([
      'not-recreated-alias',
      'not-recreated-alias',
    ]);
  });

  test('an alias name must run to the end of the name', () => {
    const container = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix\nextra'] };
    const sibling = { Id: ID_B, Names: ['/termix'] };

    const result = filterRecreatedContainerAliases([container, sibling], []);

    expect(result.skippedContainerIds.size).toBe(0);
    expect(result.decisions[0]).toMatchObject({ reason: 'not-recreated-alias' });
  });

  test('records a container without an id as unknown', () => {
    const result = filterRecreatedContainerAliases([{ Names: ['/termix'] }], []);

    expect(result.decisions).toEqual([
      expect.objectContaining({
        containerId: '(unknown)',
        containerName: 'termix',
        decision: 'allowed',
        reason: 'not-recreated-alias',
      }),
    ]);
  });

  test('a container without an id is not a sibling that owns the base name', () => {
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'] };
    const withoutId = { Names: ['/termix'] };

    const result = filterRecreatedContainerAliases([alias, withoutId], []);

    expect(result.containersToWatch).toEqual([alias, withoutId]);
    expect(result.decisions[0]).toMatchObject({ reason: 'alias-allowed-no-collision' });
  });

  test('a sibling registers every one of its names, not only the first', () => {
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'] };
    const sibling = { Id: ID_B, Names: ['/other', '/termix'] };

    const result = filterRecreatedContainerAliases([alias, sibling], []);

    expect(result.skippedContainerIds).toEqual(new Set([ID_A]));
    expect(result.decisions[0]).toMatchObject({ reason: 'base-name-present-in-docker' });
  });

  test('two aliases of the same missing base name do not collide with each other', () => {
    const first = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'] };
    const second = { Id: ID_B, Names: ['/bbbbbbbbbbbb_termix'] };

    const result = filterRecreatedContainerAliases([first, second], []);

    expect(result.containersToWatch).toEqual([first, second]);
    expect(result.decisions.map((decision) => decision.reason)).toEqual([
      'alias-allowed-no-collision',
      'alias-allowed-no-collision',
    ]);
  });

  test('strips only the leading slash from sibling names', () => {
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_team/web'] };
    const sibling = { Id: ID_B, Names: ['team/web'] };

    const result = filterRecreatedContainerAliases([alias, sibling], []);

    expect(result.skippedContainerIds).toEqual(new Set([ID_A]));
  });

  test('strips only the leading slash when the alias lists the base name itself', () => {
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_team/web', 'team/web'] };

    const result = filterRecreatedContainerAliases([alias], []);

    expect(result.skippedContainerIds).toEqual(new Set([ID_A]));
    expect(result.decisions[0]).toMatchObject({ reason: 'base-name-present-in-docker' });
  });

  test('ignores non-string names on the alias itself', () => {
    const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix', 42 as unknown as string] };

    const result = filterRecreatedContainerAliases([alias], []);

    expect(result.containersToWatch).toEqual([alias]);
    expect(result.decisions[0]).toMatchObject({ reason: 'alias-allowed-no-collision' });
  });

  describe('freshness window', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    function reasonFor(created: unknown) {
      const alias = { Id: ID_A, Names: ['/aaaaaaaaaaaa_termix'], Created: created };
      return filterRecreatedContainerAliases([alias], []).decisions[0].reason;
    }

    test('an alias created exactly 30 seconds ago is still fresh', () => {
      vi.setSystemTime(1_700_000_030_000);

      expect(reasonFor(1_700_000_000)).toBe('fresh-recreated-alias');
      expect(reasonFor('1700000000')).toBe('fresh-recreated-alias');
    });

    test('an alias created over 30 seconds ago is not fresh', () => {
      vi.setSystemTime(1_700_000_030_001);

      expect(reasonFor(1_700_000_000)).toBe('alias-allowed-no-collision');
    });

    test('a Created value that is zero or negative says nothing about the age', () => {
      vi.setSystemTime(10_000);

      expect(reasonFor(0)).toBe('alias-allowed-no-collision');
      expect(reasonFor(-5)).toBe('alias-allowed-no-collision');
      expect(reasonFor('-5')).toBe('alias-allowed-no-collision');
    });

    test('a numeric Created string of zero is read as a date, not as the epoch', () => {
      const zeroAsDate = Date.parse('0');
      vi.setSystemTime(zeroAsDate + 10_000);

      expect(reasonFor('0')).toBe('fresh-recreated-alias');
    });

    test('a blank or unparseable Created string says nothing about the age', () => {
      vi.setSystemTime(10_000);

      expect(reasonFor('')).toBe('alias-allowed-no-collision');
      expect(reasonFor('   ')).toBe('alias-allowed-no-collision');
      expect(reasonFor('not a date')).toBe('alias-allowed-no-collision');
    });

    test('reads a Created value of exactly 10^12 as milliseconds', () => {
      vi.setSystemTime(1_000_000_001_000);

      expect(reasonFor(1_000_000_000_000)).toBe('fresh-recreated-alias');
      expect(reasonFor('1000000000000')).toBe('fresh-recreated-alias');
    });
  });
});

describe('filterPendingDiscoveries debug output', () => {
  const longId = 'abcdef0123456789abcdef0123456789';

  test('names a nameless container by the start of its id', () => {
    const debug = vi.fn();

    filterPendingDiscoveries([{ Id: longId, Names: [] }], [], {
      settleMs: 30_000,
      pendingDiscoveries: new Map(),
      debug,
    });

    expect(debug).toHaveBeenCalledWith(
      'abcdef012345 - New container discovered; entering 30000ms discovery settling window before registration (#156)',
    );
  });

  test('reports a rename by the start of the id, only when the name changed', () => {
    const debug = vi.fn();
    const pendingDiscoveries = new Map();
    const options = { settleMs: 30_000, pendingDiscoveries, nowMs: 1_000, debug };

    filterPendingDiscoveries([{ Id: longId, Names: ['/first'] }], [], options);
    filterPendingDiscoveries([{ Id: longId, Names: ['/first'] }], [], options);
    expect(debug.mock.calls.some(([message]) => message.includes('renamed'))).toBe(false);

    filterPendingDiscoveries([{ Id: longId, Names: ['/second'] }], [], options);

    expect(debug).toHaveBeenCalledWith(
      'abcdef012345 - Container renamed during discovery settling window (first -> second)',
    );
    expect(pendingDiscoveries.get(longId)?.name).toBe('second');
  });

  test('getSettledContainersToWatch sends the settling debug output to the watcher log', () => {
    const watcher = {
      configuration: { cron: '0 * * * *' },
      pendingDiscoveries: new Map(),
      log: { debug: vi.fn() },
    };

    const result = getSettledContainersToWatch([{ Id: longId, Names: ['/app'] }], [], watcher);

    expect(result).toEqual([]);
    expect(watcher.log.debug).toHaveBeenCalledWith(
      'app - New container discovered; entering 30000ms discovery settling window before registration (#156)',
    );
  });
});

describe('tag policy fallbacks', () => {
  const noImgset = () => undefined;

  function createContainer(overrides: Record<string, unknown> = {}) {
    return {
      name: 'web',
      image: { name: 'library/app', registry: { url: 'registry.example' } },
      ...overrides,
    } as unknown as Container;
  }

  test('keeps the persisted ceiling when the watcher sets none', () => {
    const policy = resolveEffectiveContainerTagPolicy(
      createContainer({ tagCeiling: 'minor' }),
      undefined,
      noImgset,
    );

    expect(policy.tagCeiling).toBe('minor');
  });

  test('a persisted ceiling wins over the watcher default', () => {
    const policy = resolveEffectiveContainerTagPolicy(
      createContainer({ tagCeiling: 'minor' }),
      { ceiling: 'major' },
      noImgset,
    );

    expect(policy.tagCeiling).toBe('minor');
  });

  test('falls back to the watcher ceiling when nothing is persisted', () => {
    const policy = resolveEffectiveContainerTagPolicy(
      createContainer(),
      { ceiling: 'major' },
      noImgset,
    );

    expect(policy.tagCeiling).toBe('major');
  });
});

describe('dd.depends_on.action', () => {
  test.each(['update', 'restart'] as const)('accepts %s without a warning', (action) => {
    const warn = vi.fn();

    const resolved = resolveDependsOnFromLabels(
      { 'dd.depends_on': 'db', 'dd.depends_on.action': action },
      'web',
      { warn, warnedInvalidActions: new Set(), warnedSelfReferences: new Set() },
    );

    expect(resolved).toEqual({ dependsOn: ['db'], dependsOnAction: action });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('getMatchingImgsetConfiguration', () => {
  const image = { path: 'library/nginx', domain: 'docker.io' };

  test('returns nothing for a null imgset block', () => {
    expect(getMatchingImgsetConfiguration(image, null as any)).toBeUndefined();
  });

  test('matches an imgset that uses the match key', () => {
    expect(getMatchingImgsetConfiguration(image, { viaMatch: { match: 'nginx' } })).toMatchObject({
      name: 'viaMatch',
    });
  });

  test('skips an imgset with no image pattern', () => {
    expect(
      getMatchingImgsetConfiguration(image, {
        empty: { display: { name: 'No pattern' } },
        real: { image: 'nginx' },
      }),
    ).toMatchObject({ name: 'real' });
    expect(
      getMatchingImgsetConfiguration(image, { empty: { display: { name: 'No pattern' } } }),
    ).toBeUndefined();
  });

  test('the most specific pattern wins whichever order the imgsets are listed in', () => {
    const specific = { image: 'docker.io/library/nginx' };
    const broad = { image: 'nginx' };

    expect(getMatchingImgsetConfiguration(image, { alpha: specific, zebra: broad })).toMatchObject({
      name: 'alpha',
    });
    expect(getMatchingImgsetConfiguration(image, { zebra: broad, alpha: specific })).toMatchObject({
      name: 'alpha',
    });
    expect(getMatchingImgsetConfiguration(image, { zebra: specific, alpha: broad })).toMatchObject({
      name: 'zebra',
    });
  });

  test('imgsets with equal specificity are ordered by name', () => {
    expect(
      getMatchingImgsetConfiguration(image, {
        zebra: { image: 'nginx' },
        alpha: { image: 'nginx' },
      }),
    ).toMatchObject({ name: 'alpha' });
    expect(
      getMatchingImgsetConfiguration(image, {
        alpha: { image: 'nginx' },
        zebra: { image: 'nginx' },
      }),
    ).toMatchObject({ name: 'alpha' });
  });
});
