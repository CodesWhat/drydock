import logger from '../log/index.js';
import {
  type ActionPolicyTrigger,
  isTriggerThresholdReached,
  resolveForTrigger,
  selectActionTrigger,
} from './action-policy.js';
import type { Container } from './container.js';

vi.mock('../log/index.js', () => ({
  default: {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
    ...overrides,
  } as Container;
}

function makeTrigger(
  id: string,
  overrides: Partial<ActionPolicyTrigger> = {},
): ActionPolicyTrigger {
  return {
    type: 'docker',
    getId: () => id,
    configuration: {},
    ...overrides,
  } as ActionPolicyTrigger;
}

describe('resolveForTrigger mutant coverage', () => {
  test('a trigger with no configuration at all behaves as auto=all', () => {
    const trigger = { type: 'docker', getId: () => 'docker.update' } as ActionPolicyTrigger;
    expect(resolveForTrigger(trigger, makeContainer())).toStrictEqual({ state: 'auto' });
  });

  test('an undefined auto setting behaves as auto=all', () => {
    expect(
      resolveForTrigger(makeTrigger('t', { configuration: {} }), makeContainer()),
    ).toStrictEqual({
      state: 'auto',
    });
  });

  test('the legacy boolean auto values map to all and none', () => {
    expect(
      resolveForTrigger(makeTrigger('t', { configuration: { auto: true } }), makeContainer()),
    ).toStrictEqual({ state: 'auto' });
    expect(
      resolveForTrigger(makeTrigger('t', { configuration: { auto: false } }), makeContainer()),
    ).toStrictEqual({ state: 'manual' });
  });

  test('a mixed-case auto mode is lowercased', () => {
    const trigger = makeTrigger('t', { configuration: { auto: 'OnAuto' as never } });
    expect(resolveForTrigger(trigger, makeContainer({ actionTriggerAuto: 't' }))).toStrictEqual({
      state: 'auto',
    });
    expect(resolveForTrigger(trigger, makeContainer())).toStrictEqual({
      state: 'blocked',
      reason: 'not-included',
    });
  });

  test('oninclude: an auto label alone does not grant access', () => {
    const trigger = makeTrigger('t', { configuration: { auto: 'oninclude' } });
    expect(resolveForTrigger(trigger, makeContainer({ actionTriggerAuto: 't' }))).toStrictEqual({
      state: 'blocked',
      reason: 'not-included',
    });
  });

  test('oninclude: an include label grants access and runs automatically', () => {
    const trigger = makeTrigger('t', { configuration: { auto: 'oninclude' } });
    expect(resolveForTrigger(trigger, makeContainer({ actionTriggerInclude: 't' }))).toStrictEqual({
      state: 'auto',
    });
  });

  test('onauto: an include label alone is access without auto', () => {
    const trigger = makeTrigger('t', { configuration: { auto: 'onauto' } });
    expect(resolveForTrigger(trigger, makeContainer({ actionTriggerInclude: 't' }))).toStrictEqual({
      state: 'manual',
    });
  });

  test('manual=all grants manual access only while the container has no include label', () => {
    const trigger = makeTrigger('t', { configuration: { auto: 'onauto', manual: 'all' } });
    expect(resolveForTrigger(trigger, makeContainer())).toStrictEqual({ state: 'manual' });
    expect(
      resolveForTrigger(trigger, makeContainer({ actionTriggerInclude: 'other' })),
    ).toStrictEqual({ state: 'blocked', reason: 'not-included' });
  });

  test('manual=oninclude does not open access', () => {
    const trigger = makeTrigger('t', { configuration: { auto: 'onauto', manual: 'oninclude' } });
    expect(resolveForTrigger(trigger, makeContainer())).toStrictEqual({
      state: 'blocked',
      reason: 'not-included',
    });
  });

  test('a trigger with no configuration still honours a container exclude', () => {
    const trigger = { type: 'docker', getId: () => 'docker.update' } as ActionPolicyTrigger;
    expect(
      resolveForTrigger(trigger, makeContainer({ actionTriggerExclude: 'docker.update' })),
    ).toStrictEqual({ state: 'blocked', reason: 'excluded', excludedBy: 'label' });
  });
});

describe('selectActionTrigger mutant coverage', () => {
  const composeLabels = {
    'com.docker.compose.project': 'demo',
    'com.docker.compose.service': 'web',
  };

  test('a portainer trigger is a candidate for a compose container with a tag update', () => {
    const portainer = makeTrigger('portainer.update', {
      type: 'portainer',
      configuration: { auto: 'all' },
    });
    const selected = selectActionTrigger(
      { 'portainer.update': portainer },
      makeContainer({ labels: composeLabels }),
    );
    expect(selected?.trigger).toBe(portainer);
    expect(selected?.triggerId).toBe('portainer.update');
    expect(selected?.state).toBe('auto');
  });

  test('a trigger type outside docker, dockercompose and portainer is never a candidate', () => {
    const command = makeTrigger('command.update', { type: 'command' as never });
    expect(selectActionTrigger({ 'command.update': command }, makeContainer())).toBeUndefined();
  });

  test('triggerTypes scopes candidates before ranking', () => {
    const docker = makeTrigger('docker.update', { type: 'docker' });
    const compose = makeTrigger('compose.update', { type: 'dockercompose' });
    const triggers = { 'compose.update': compose, 'docker.update': docker };
    expect(
      selectActionTrigger(triggers, makeContainer(), { triggerTypes: ['docker'] })?.triggerId,
    ).toBe('docker.update');
    expect(
      selectActionTrigger(triggers, makeContainer(), { triggerTypes: ['portainer'] }),
    ).toBeUndefined();
    expect(selectActionTrigger(triggers, makeContainer())?.triggerId).toBe('compose.update');
  });

  test('requireAuto skips a manual candidate and takes a later auto one', () => {
    const manual = makeTrigger('t-manual', { configuration: { auto: 'none' } });
    const auto = makeTrigger('t-auto', { configuration: { auto: 'all' } });
    const triggers = { first: manual, second: auto };
    expect(selectActionTrigger(triggers, makeContainer())?.triggerId).toBe('t-manual');
    expect(selectActionTrigger(triggers, makeContainer(), { requireAuto: true })?.triggerId).toBe(
      't-auto',
    );
  });

  test('an excluded candidate is a hard stop even when a later candidate would authorise', () => {
    const excluded = makeTrigger('t-excluded', { configuration: { auto: 'all' } });
    const open = makeTrigger('t-open', { configuration: { auto: 'all' } });
    const selected = selectActionTrigger(
      { first: excluded, second: open },
      makeContainer({ actionTriggerExclude: 't-excluded' }),
    );
    expect(selected).toMatchObject({
      state: 'blocked',
      reason: 'excluded',
      excludedBy: 'label',
      triggerId: 't-excluded',
    });
  });

  test('a not-included candidate is skipped and the walk continues', () => {
    const declining = makeTrigger('t-declining', { configuration: { auto: 'oninclude' } });
    const open = makeTrigger('t-open', { configuration: { auto: 'all' } });
    const selected = selectActionTrigger({ first: declining, second: open }, makeContainer());
    expect(selected?.triggerId).toBe('t-open');
  });

  describe('tied-candidate warning', () => {
    function tie(ids: string[], order: string[] = ids) {
      const byId = Object.fromEntries(
        ids.map((id) => [id, makeTrigger(id, { configuration: { auto: 'all' } })]),
      );
      const triggers = Object.fromEntries(order.map((id) => [id, byId[id]]));
      return selectActionTrigger(triggers, makeContainer());
    }

    beforeEach(() => {
      vi.mocked(logger.warn).mockClear();
    });

    test('names the tied ids and how to disambiguate', () => {
      tie(['msg-a', 'msg-b']);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        'Multiple action triggers are equally specific for a container (msg-a, msg-b); ' +
          'the one registered first wins. Configure dd.action.include/dd.action.exclude, or a ' +
          'compose file path, to disambiguate.',
      );
    });

    test('dedupes the same tied set regardless of registration order', () => {
      tie(['order-a', 'order-b'], ['order-a', 'order-b']);
      tie(['order-a', 'order-b'], ['order-b', 'order-a']);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    test('keeps two different tied sets apart even when their ids concatenate the same', () => {
      tie(['x', 'yz']);
      tie(['xy', 'z']);
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    test('does not warn for a single candidate', () => {
      tie(['solo-only']);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    test('does not warn when the top tier has one member and a lower tier has several', () => {
      const compose = makeTrigger('lone-compose', { type: 'dockercompose' });
      const dockerOne = makeTrigger('lone-docker-1');
      const dockerTwo = makeTrigger('lone-docker-2');
      selectActionTrigger({ a: dockerOne, b: dockerTwo, c: compose }, makeContainer());
      // compose catch-all (rank 1) outranks generic docker (rank 2); the docker pair is not the top tier.
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});

describe('isTriggerThresholdReached mutant coverage', () => {
  test('defaults to the all threshold when none is configured', () => {
    const container = makeContainer({ updateKind: { kind: 'unknown' } as never });
    expect(isTriggerThresholdReached(makeTrigger('t'), container)).toBe(true);
  });

  test('a trigger with no configuration defaults to the all threshold', () => {
    const trigger = { type: 'docker', getId: () => 't' } as ActionPolicyTrigger;
    expect(isTriggerThresholdReached(trigger, makeContainer())).toBe(true);
  });

  test('applies the configured threshold', () => {
    const minorUpdate = makeContainer();
    expect(
      isTriggerThresholdReached(
        makeTrigger('t', { configuration: { threshold: 'major-only' } }),
        minorUpdate,
      ),
    ).toBe(false);
    expect(
      isTriggerThresholdReached(
        makeTrigger('t', { configuration: { threshold: 'minor-only' } }),
        minorUpdate,
      ),
    ).toBe(true);
  });

  test('accepts a threshold in any case', () => {
    expect(
      isTriggerThresholdReached(
        makeTrigger('t', { configuration: { threshold: 'MAJOR-ONLY' } }),
        makeContainer(),
      ),
    ).toBe(false);
  });
});
