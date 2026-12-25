/**
 * Mutation-killing tests for `references.ts`: warnings when a reference matches several
 * triggers, and dependency results that concern only the scope being edited.
 */
import type { Container } from '../../model/container.js';
import {
  checkRoutingReferences,
  evaluateDependencyOverride,
  type TriggerInfo,
} from './references.js';

function info(id: string, extras: Partial<TriggerInfo> = {}): TriggerInfo {
  return { id, type: 'docker', agent: undefined, auto: 'all', ...extras };
}

function container(id: string, name: string, extras: Partial<Container> = {}): Container {
  return { id, name, watcher: 'local', labels: {}, ...extras } as Container;
}

function dependent(id: string, name: string, on: string, extras: Partial<Container> = {}) {
  return container(id, name, { dependsOn: [on], dependsOnSource: 'label', ...extras });
}

describe('checkRoutingReferences', () => {
  test('a field with no category refuses a reference instead of throwing', () => {
    expect(checkRoutingReferences('notAField', ['ghost'], [], {})).toEqual({
      errors: [{ field: 'notAField', code: 'unknown-trigger-reference', entries: ['ghost'] }],
      warnings: [],
    });
  });

  test('no agent warning while one of the matching triggers is on the container agent', () => {
    const triggers = [info('docker.update'), info('edge.docker.update', { agent: 'edge' })];

    expect(checkRoutingReferences('actionTriggerInclude', ['update'], triggers, {})).toEqual({
      errors: [],
      warnings: [],
    });
  });

  test('no inert warning while one of the matching triggers runs onauto', () => {
    const triggers = [info('docker.update', { auto: 'onauto' }), info('dockercompose.update')];

    expect(checkRoutingReferences('actionTriggerAuto', ['update'], triggers, {})).toEqual({
      errors: [],
      warnings: [],
    });
  });
});

describe('evaluateDependencyOverride', () => {
  const web = container('w', 'web');
  const db = container('d', 'db');

  test.each([
    ['cannot resolve on another watcher', dependent('o', 'other', 'db', { watcher: 'remote' })],
    ['has ignored as cross-host', dependent('o', 'other', 'db', { agent: 'edge' })],
  ])('does not warn about a name another container %s', (_name, other) => {
    expect(evaluateDependencyOverride(['db'], new Set(['w']), [web, db, other])).toEqual({
      errors: [],
      warnings: [],
    });
  });

  test('returns the names of a cycle in code unit order', () => {
    const containers = [container('1', 'alpha'), dependent('2', 'Zeta', 'alpha')];

    expect(evaluateDependencyOverride(['Zeta'], new Set(['1']), containers).cycle).toEqual([
      'Zeta',
      'alpha',
    ]);
  });

  test('a cycle elsewhere whose ids run together the same way does not hide a new one', () => {
    const containers = [
      dependent('ab', 'left', 'right'),
      dependent('c', 'right', 'left'),
      container('a', 'web'),
      dependent('bc', 'db', 'web'),
    ];

    expect(evaluateDependencyOverride(['db'], new Set(['a']), containers).cycle).toEqual([
      'db',
      'web',
    ]);
  });
});
