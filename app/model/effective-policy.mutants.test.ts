/**
 * Mutation-killing tests for `effective-policy.ts`: optional keys are absent, not present
 * with an undefined value, when the container carries nothing for them.
 */
import type { ActionPolicyTrigger } from './action-policy.js';
import type { Container } from './container.js';
import { resolveEffectiveContainerPolicy } from './effective-policy.js';

vi.mock('../log/index.js', () => ({
  default: {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

function buildTrigger(id: string, auto: string): ActionPolicyTrigger {
  return {
    type: id.split('.')[0],
    getId: () => id,
    configuration: { auto },
  } as unknown as ActionPolicyTrigger;
}

function buildContainer(extra: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    labels: {},
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
    ...extra,
  } as Container;
}

describe('resolveEffectiveContainerPolicy optional keys', () => {
  test('a winning trigger without a reason or exclusion carries only its id and state', () => {
    const policy = resolveEffectiveContainerPolicy(buildContainer(), {
      globalUpdateMode: 'auto',
      triggers: { 'docker.local': buildTrigger('docker.local', 'all') },
    });

    expect(policy.actions.dispatch.trigger).toStrictEqual({ id: 'docker.local', state: 'auto' });
  });

  test('an update mode without a group policy carries no group key', () => {
    const policy = resolveEffectiveContainerPolicy(buildContainer(), {
      globalUpdateMode: 'manual',
      triggers: { 'docker.local': buildTrigger('docker.local', 'all') },
    });

    expect(policy.actions.updateMode).toStrictEqual({
      value: 'manual',
      source: 'global',
      global: 'manual',
    });
  });
});
