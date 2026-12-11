import type { Container } from '../model/container.js';
import {
  containerInRestriction,
  exceedsRestrictionCeiling,
  getContainerScopeFilter,
  getKeyRestrictions,
  LOCAL_AGENT_RESTRICTION_VALUE,
} from './api-key-restrictions.js';

function container(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    labels: {},
    ...overrides,
  } as Container;
}

function keyPrincipal(restrictions?: Record<string, string[]>) {
  return {
    kind: 'api-key' as const,
    username: 'k',
    keyId: 'abcdef012345',
    scopes: ['read'],
    parentKeyId: null,
    ...(restrictions ? { restrictions } : {}),
  };
}

describe('containerInRestriction', () => {
  test('no restrictions, an empty object and an unrestricted dimension all match everything', () => {
    expect(containerInRestriction(container(), undefined)).toBe(true);
    expect(containerInRestriction(container(), {})).toBe(true);
    expect(containerInRestriction(container({ agent: 'edge-a' }), { watchers: ['local'] })).toBe(
      true,
    );
  });

  describe('agents', () => {
    test('matches a container owned by a listed agent and refuses another agent', () => {
      const restrictions = { agents: ['edge-a', 'edge-b'] };
      expect(containerInRestriction(container({ agent: 'edge-a' }), restrictions)).toBe(true);
      expect(containerInRestriction(container({ agent: 'edge-b' }), restrictions)).toBe(true);
      expect(containerInRestriction(container({ agent: 'edge-c' }), restrictions)).toBe(false);
    });

    test('matching is exact: no case folding, no prefix, no substring', () => {
      const restrictions = { agents: ['edge-a'] };
      expect(containerInRestriction(container({ agent: 'Edge-A' }), restrictions)).toBe(false);
      expect(containerInRestriction(container({ agent: 'edge-ab' }), restrictions)).toBe(false);
      expect(containerInRestriction(container({ agent: 'edge' }), restrictions)).toBe(false);
    });

    test("the controller's own containers match only when the list holds the reserved value", () => {
      expect(LOCAL_AGENT_RESTRICTION_VALUE).toBe('@controller');
      expect(containerInRestriction(container(), { agents: ['edge-a'] })).toBe(false);
      expect(
        containerInRestriction(container(), { agents: ['edge-a', LOCAL_AGENT_RESTRICTION_VALUE] }),
      ).toBe(true);
      expect(
        containerInRestriction(container({ agent: '' }), {
          agents: [LOCAL_AGENT_RESTRICTION_VALUE],
        }),
      ).toBe(true);
    });

    test('an agent-owned container does not match the reserved value', () => {
      expect(
        containerInRestriction(container({ agent: 'edge-a' }), {
          agents: [LOCAL_AGENT_RESTRICTION_VALUE],
        }),
      ).toBe(false);
    });

    test('an agent named local is not the controller, and the controller is not an agent named local', () => {
      expect(containerInRestriction(container({ agent: 'local' }), { agents: ['local'] })).toBe(
        true,
      );
      expect(containerInRestriction(container(), { agents: ['local'] })).toBe(false);
      expect(
        containerInRestriction(container({ agent: 'local' }), {
          agents: [LOCAL_AGENT_RESTRICTION_VALUE],
        }),
      ).toBe(false);
    });
  });

  describe('watchers', () => {
    test('matches a listed watcher and refuses another', () => {
      const restrictions = { watchers: ['prod', 'staging'] };
      expect(containerInRestriction(container({ watcher: 'prod' }), restrictions)).toBe(true);
      expect(containerInRestriction(container({ watcher: 'staging' }), restrictions)).toBe(true);
      expect(containerInRestriction(container({ watcher: 'dev' }), restrictions)).toBe(false);
    });
  });

  describe('groups', () => {
    test('uses the same group the groups API reports: dd.group first, then compose, then swarm', () => {
      const restrictions = { groups: ['media'] };
      expect(
        containerInRestriction(container({ labels: { 'dd.group': 'media' } }), restrictions),
      ).toBe(true);
      expect(
        containerInRestriction(
          container({ labels: { 'com.docker.compose.project': 'media' } }),
          restrictions,
        ),
      ).toBe(true);
      expect(
        containerInRestriction(
          container({ labels: { 'com.docker.stack.namespace': 'media' } }),
          restrictions,
        ),
      ).toBe(true);
      expect(
        containerInRestriction(
          container({ labels: { 'dd.group': 'other', 'com.docker.compose.project': 'media' } }),
          restrictions,
        ),
      ).toBe(false);
    });

    test('an ungrouped container never matches a group allowlist', () => {
      expect(containerInRestriction(container(), { groups: ['media'] })).toBe(false);
      expect(containerInRestriction(container({ labels: undefined }), { groups: ['media'] })).toBe(
        false,
      );
    });
  });

  test('every dimension that is present must match (AND), any value in a list will do (OR)', () => {
    const restrictions = {
      agents: ['edge-a', 'edge-b'],
      watchers: ['prod'],
      groups: ['media', 'infra'],
    };
    const inScope = container({
      agent: 'edge-b',
      watcher: 'prod',
      labels: { 'dd.group': 'infra' },
    });
    expect(containerInRestriction(inScope, restrictions)).toBe(true);
    expect(containerInRestriction({ ...inScope, agent: 'edge-z' }, restrictions)).toBe(false);
    expect(containerInRestriction({ ...inScope, watcher: 'dev' }, restrictions)).toBe(false);
    expect(containerInRestriction({ ...inScope, labels: {} }, restrictions)).toBe(false);
  });

  test('a dimension that is somehow present and empty matches nothing rather than everything', () => {
    expect(containerInRestriction(container(), { agents: [] })).toBe(false);
  });
});

describe('getKeyRestrictions', () => {
  test('is the restrictions of an api-key principal, and nothing for anyone else', () => {
    const restrictions = { agents: ['edge-a'] };
    expect(getKeyRestrictions({ principal: keyPrincipal(restrictions) })).toEqual(restrictions);
    expect(getKeyRestrictions({ principal: keyPrincipal() })).toBeUndefined();
    expect(
      getKeyRestrictions({ principal: { kind: 'session', username: 'scott' } }),
    ).toBeUndefined();
    expect(getKeyRestrictions({})).toBeUndefined();
  });
});

describe('getContainerScopeFilter', () => {
  test('is undefined for sessions, unrestricted keys and anonymous requests', () => {
    expect(getContainerScopeFilter({})).toBeUndefined();
    expect(
      getContainerScopeFilter({ principal: { kind: 'session', username: 'scott' } }),
    ).toBeUndefined();
    expect(getContainerScopeFilter({ principal: keyPrincipal() })).toBeUndefined();
  });

  test('is a predicate over the key restrictions for a restricted key', () => {
    const filter = getContainerScopeFilter({
      principal: keyPrincipal({ agents: ['edge-a'] }),
    });
    expect(filter?.(container({ agent: 'edge-a' }))).toBe(true);
    expect(filter?.(container({ agent: 'edge-b' }))).toBe(false);
  });
});

describe('exceedsRestrictionCeiling', () => {
  test('an unrestricted parent places no ceiling', () => {
    expect(exceedsRestrictionCeiling(undefined, undefined)).toEqual([]);
    expect(exceedsRestrictionCeiling(undefined, { agents: ['edge-a'] })).toEqual([]);
  });

  test('a restricted parent refuses an unrestricted child, naming every dimension', () => {
    expect(exceedsRestrictionCeiling({ agents: ['edge-a'], groups: ['media'] }, undefined)).toEqual(
      ['agents', 'groups'],
    );
  });

  test('a child that narrows to a subset is allowed, and may add dimensions', () => {
    expect(
      exceedsRestrictionCeiling(
        { agents: ['edge-a', 'edge-b'] },
        { agents: ['edge-a'], watchers: ['prod'] },
      ),
    ).toEqual([]);
    expect(exceedsRestrictionCeiling({ agents: ['edge-a'] }, { agents: ['edge-a'] })).toEqual([]);
  });

  test('a child that widens a dimension, or drops one, is refused', () => {
    expect(
      exceedsRestrictionCeiling({ agents: ['edge-a'] }, { agents: ['edge-a', 'edge-b'] }),
    ).toEqual(['agents']);
    expect(exceedsRestrictionCeiling({ agents: ['edge-a'] }, { agents: ['edge-b'] })).toEqual([
      'agents',
    ]);
    expect(
      exceedsRestrictionCeiling(
        { agents: ['edge-a'], groups: ['media'] },
        { agents: ['edge-a'], watchers: ['prod'] },
      ),
    ).toEqual(['groups']);
  });
});
