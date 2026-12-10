import type { Container } from './container.js';
import {
  applyLabelOwnedState,
  buildLabelOwnedState,
  captureDeclaredFromFlat,
  composeAgentEnforcedRouting,
  inferDeclaredSources,
  isEntryPermittedByDeclared,
  LABEL_OWNED_FIELDS,
  type LabelOwnedState,
  parseLabelOverrideFields,
  parseLabelOwnedState,
  pickLabelOwnedFlat,
  stripAgentLabelOwnedState,
  toDeclaredProjection,
} from './label-owned.js';

function containerWith(overrides: Record<string, unknown> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    displayName: 'web',
    displayIcon: 'mdi:docker',
    status: 'running',
    watcher: 'local',
    ...overrides,
  } as unknown as Container;
}

function sourcesOf(overrides: Record<string, unknown>) {
  const container = containerWith(overrides);
  return inferDeclaredSources(captureDeclaredFromFlat(container), container, undefined);
}

const FIELD_NAMES = LABEL_OWNED_FIELDS.map((spec) => spec.field);

function validStateDocument(source = 'label') {
  const sources = Object.fromEntries(FIELD_NAMES.map((field) => [field, source]));
  return { v: 1, declared: {}, declaredSources: sources, sources };
}

describe('label-owned stored override documents', () => {
  test.each([
    ['a number', 5],
    ['true', true],
    ['a JSON number', '7'],
    ['a JSON string', '"text"'],
    ['null', null],
    ['a JSON array', '[]'],
  ])('reads %s as not an object', (_name, raw) => {
    expect(parseLabelOverrideFields(raw)).toEqual({
      fields: {},
      invalid: [{ field: '*', reason: 'not an object' }],
    });
  });

  test('refuses an entry that is a callable carrying valid-looking properties', () => {
    const entry = Object.assign(() => undefined, {
      value: 'TV',
      updatedAt: 'now',
      updatedBy: 'user:admin',
    });
    expect(parseLabelOverrideFields({ displayName: entry })).toEqual({
      fields: {},
      invalid: [{ field: 'displayName', reason: 'invalid value' }],
    });
  });

  test.each([
    ['a missing updatedAt', { value: 'TV', updatedBy: 'user:admin' }],
    ['a numeric updatedAt', { value: 'TV', updatedAt: 1, updatedBy: 'user:admin' }],
    ['a missing updatedBy', { value: 'TV', updatedAt: 'now' }],
    ['a numeric updatedBy', { value: 'TV', updatedAt: 'now', updatedBy: 1 }],
  ])('drops an entry with %s', (_name, entry) => {
    expect(parseLabelOverrideFields({ displayName: entry })).toEqual({
      fields: {},
      invalid: [{ field: 'displayName', reason: 'invalid value' }],
    });
  });

  test('keeps an entry whose provenance fields are both strings', () => {
    const entry = { value: 'TV', updatedAt: 'now', updatedBy: 'user:admin' };
    expect(parseLabelOverrideFields({ displayName: entry })).toEqual({
      fields: { displayName: entry },
      invalid: [],
    });
  });
});

describe('label-owned declared source inference', () => {
  test.each([
    ['display name', 'displayName', 'Other', 'dd.display.name', 'TV'],
    ['display icon', 'displayIcon', 'hl:other', 'dd.display.icon', 'sh:tv'],
  ])(
    'a non-blank %s label that differs from the declared value is not its source',
    (_name, field, value, labelKey, label) => {
      expect(
        sourcesOf({ [field]: value, labels: { [labelKey]: label } })[field as 'displayName'],
      ).toBe('watcher');
    },
  );

  test('a blank icon label does not claim a blank icon even when they match', () => {
    expect(sourcesOf({ displayIcon: ' ', labels: { 'dd.display.icon': ' ' } }).displayIcon).toBe(
      'watcher',
    );
  });

  test.each([
    [
      'a different valid action',
      { dependsOnAction: 'update', labels: { 'dd.depends_on.action': 'restart' } },
    ],
    [
      'the same unsupported action',
      { dependsOnAction: 'bogus', labels: { 'dd.depends_on.action': ' Bogus ' } },
    ],
  ])('dependsOnAction with %s is the default, not the label', (_name, overrides) => {
    expect(sourcesOf(overrides).dependsOnAction).toBe('default');
  });
});

describe('label-owned routing entry overlap', () => {
  test('a declared reference that is no dotted suffix of the entry does not decide it', () => {
    expect(isEntryPermittedByDeclared('b.c', 'a, b.c')).toBe(true);
  });

  test('only a full dotted suffix overlaps, not a shared tail segment', () => {
    expect(isEntryPermittedByDeclared('b.c', 'x.c, b.c')).toBe(true);
  });

  test('a declared id that is a suffix of the entry decides first', () => {
    expect(isEntryPermittedByDeclared('slack.a', 'a, slack.a')).toBe(false);
  });

  test('an entry id that is a suffix of the declared id is decided by it too', () => {
    expect(isEntryPermittedByDeclared('a', 'slack.a, a')).toBe(false);
  });

  test('an unrelated declared reference lets the later exact reference decide', () => {
    expect(isEntryPermittedByDeclared('edge', 'other, edge')).toBe(true);
    expect(isEntryPermittedByDeclared('edge:minor', 'other, edge:all')).toBe(true);
  });

  test('exclude extras are the override text trimmed', () => {
    expect(
      composeAgentEnforcedRouting('actionTriggerExclude', undefined, ['  slack.a:major  ']),
    ).toEqual(['slack.a:major']);
    expect(composeAgentEnforcedRouting('actionTriggerExclude', 'x', ['  y  ', ' X '])).toEqual([
      'x',
      'y',
    ]);
  });
});

describe('label-owned state application', () => {
  function stateWithout(field: 'displayName' | 'displayIcon') {
    const container = containerWith({ displayName: 'Sonarr', displayIcon: 'sh:sonarr' });
    const declared = captureDeclaredFromFlat(container);
    delete declared[field];
    return buildLabelOwnedState(declared, inferDeclaredSources(declared, container, undefined), {});
  }

  test.each(['displayName', 'displayIcon'] as const)(
    'a state with no declared %s keeps the value the record already shows',
    (field) => {
      const record = containerWith({ displayName: 'Shown', displayIcon: 'sh:shown' });
      const applied = applyLabelOwnedState({ ...record }, stateWithout(field), {});
      expect(applied[field]).toBe(record[field]);
    },
  );

  test.each([
    ['label', 'label'],
    ['compose', 'compose'],
    ['watcher', undefined],
    ['unset', undefined],
  ])(
    'a declared dependency source of %s shows as %s when nothing overrides it',
    (declaredSource, expected) => {
      const container = containerWith({ dependsOn: ['db'] });
      const declared = captureDeclaredFromFlat(container);
      const sources = {
        ...inferDeclaredSources(declared, container, undefined),
        dependsOn: declaredSource,
      } as never;
      const state = buildLabelOwnedState(declared, sources, {});
      expect(applyLabelOwnedState({ ...container }, state, {}).dependsOnSource).toBe(expected);
    },
  );

  test('a stripped agent payload loses a claimed override source even with no state attached', () => {
    const claimed = containerWith({ dependsOn: ['db'], dependsOnSource: 'override' });
    const stripped = stripAgentLabelOwnedState(claimed);
    expect(stripped).not.toBe(claimed);
    expect(stripped.dependsOnSource).toBeUndefined();
    expect(stripped.dependsOn).toEqual(['db']);
    expect(claimed.dependsOnSource).toBe('override');
  });
});

describe('label-owned stored state documents', () => {
  const NINE = FIELD_NAMES.length;

  test.each([
    ['a mix of strings and numbers', ['a', 1]],
    ['only numbers', [1, 2]],
    ['a non-string element after a string', ['a', 'b', null]],
  ])('reads a declared list of %s as unknown', (_name, value) => {
    const document = validStateDocument();
    (document.declared as Record<string, unknown>).dependsOn = value;
    const parsed = parseLabelOwnedState(document);
    expect(parsed.unknown).toEqual(['dependsOn']);
    expect(parsed.state.declared.dependsOn).toBeUndefined();
  });

  test('reads a declared list of strings and an empty list as readable', () => {
    const document = validStateDocument();
    Object.assign(document.declared, { dependsOn: ['a', 'b'], notificationTriggerInclude: [] });
    const parsed = parseLabelOwnedState(document);
    expect(parsed.unknown).toEqual([]);
    expect(parsed.state.declared).toEqual({
      dependsOn: ['a', 'b'],
      notificationTriggerInclude: [],
    });
  });

  test('keeps only the fields that carry a declared value', () => {
    const document = validStateDocument();
    Object.assign(document.declared, { displayName: 'Sonarr' });
    const parsed = parseLabelOwnedState(document);
    expect(Object.keys(parsed.state.declared)).toEqual(['displayName']);
    expect(parsed.state.v).toBe(1);
  });

  test.each([
    ['an array carrying a valid state', Object.assign([], validStateDocument())],
    ['a function carrying a valid state', Object.assign(() => undefined, validStateDocument())],
  ])('reads %s as every field unknown', (_name, raw) => {
    expect(parseLabelOwnedState(raw).unknown).toHaveLength(NINE);
  });

  test('reads a state of an unknown version as unknown even when its sections look valid', () => {
    const parsed = parseLabelOwnedState({ ...validStateDocument(), v: 2 });
    expect(parsed.unknown).toHaveLength(NINE);
    expect(Object.values(parsed.state.declaredSources)).toEqual(Array(NINE).fill('unset'));
    expect(Object.values(parsed.state.sources)).toEqual(Array(NINE).fill('unset'));
  });

  test.each([
    ['declaredSources', null],
    ['declaredSources', undefined],
    ['declaredSources', 'label'],
    ['sources', null],
    ['sources', undefined],
    ['sources', 'label'],
  ])('reads a version 1 state whose %s is %s as unknown without throwing', (key, value) => {
    const document: Record<string, unknown> = validStateDocument();
    document[key] = value;
    const parsed = parseLabelOwnedState(document);
    expect(parsed.unknown).toHaveLength(NINE);
    expect(parsed.state.v).toBe(1);
  });

  test.each([
    ['declared is null', { declared: null }],
    ['declared is a string', { declared: 'x' }],
    ['both sections are missing', { declaredSources: undefined, sources: undefined }],
    ['the version is missing', { v: undefined }],
  ])('reads a state where %s without throwing', (_name, patch) => {
    const parsed = parseLabelOwnedState({ ...validStateDocument(), ...patch });
    expect(parsed.unknown).toHaveLength(NINE);
  });

  test('reads a non-object and an unversioned object without throwing', () => {
    for (const raw of [
      null,
      undefined,
      5,
      true,
      'x',
      [],
      {},
      { declaredSources: {}, sources: {} },
    ]) {
      expect(parseLabelOwnedState(raw).unknown).toHaveLength(NINE);
    }
  });

  test('rebuilds the state it parsed with the sources it read', () => {
    const parsed = parseLabelOwnedState(validStateDocument('watcher'));
    const expected: LabelOwnedState['sources'] = Object.fromEntries(
      FIELD_NAMES.map((field) => [field, 'watcher']),
    ) as LabelOwnedState['sources'];
    expect(parsed.state.sources).toEqual(expected);
    expect(parsed.state.declaredSources).toEqual(expected);
  });
});

describe('label-owned flat record views', () => {
  test('picks exactly the nine label-owned fields and the dependency source', () => {
    const container = containerWith({
      displayName: 'Sonarr',
      displayIcon: 'sh:sonarr',
      dependsOn: ['db'],
      dependsOnAction: 'restart',
      notificationTriggerInclude: 'slack.a',
      notificationTriggerExclude: 'slack.b',
      actionTriggerInclude: 'docker.c',
      actionTriggerExclude: 'docker.d',
      actionTriggerAuto: 'docker.e',
      dependsOnSource: 'compose',
      status: 'running',
    });
    expect(pickLabelOwnedFlat(container)).toEqual({
      displayName: 'Sonarr',
      displayIcon: 'sh:sonarr',
      dependsOn: ['db'],
      dependsOnAction: 'restart',
      notificationTriggerInclude: 'slack.a',
      notificationTriggerExclude: 'slack.b',
      actionTriggerInclude: 'docker.c',
      actionTriggerExclude: 'docker.d',
      actionTriggerAuto: 'docker.e',
      dependsOnSource: 'compose',
    });
    expect(Object.keys(pickLabelOwnedFlat(containerWith())).sort()).toEqual(
      [...FIELD_NAMES, 'dependsOnSource'].sort(),
    );
  });

  test.each([
    ['label', 'label'],
    ['compose', 'compose'],
    ['watcher', undefined],
    ['unset', undefined],
  ])('projects a declared dependency source of %s as %s', (declaredSource, expected) => {
    const container = containerWith({ dependsOn: ['db'] });
    const declared = captureDeclaredFromFlat(container);
    const sources = {
      ...inferDeclaredSources(declared, container, undefined),
      dependsOn: declaredSource,
    } as never;
    const state = buildLabelOwnedState(declared, sources, {});
    const shown = applyLabelOwnedState({ ...container, dependsOnSource: 'override' }, state, {});
    expect(toDeclaredProjection(shown).dependsOnSource).toBe(expected);
  });
});
