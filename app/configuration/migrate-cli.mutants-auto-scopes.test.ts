import { describe, expect, test } from 'vitest';

import { migrateLegacyConfigContent } from './migrate-cli.js';

// Pins the WUD AUTO default, GitHub owner/repo pairing and duplicate-key guard that Stryker
// flagged as untested. Expected outputs are the full migrated text.
function migrateWud(content: string) {
  return migrateLegacyConfigContent(content, 'wud');
}

describe('WUD action trigger without AUTO', () => {
  test('only TRIGGER_ keys are candidates, not any key with a matching tail', () => {
    // Without the TRIGGER_ check `WATCHER_` (eight characters) would be sliced like it.
    const migrated = migrateWud('WUD_WATCHER_DOCKER_ABC_FOO=1');

    expect(migrated.content).toBe('DD_WATCHER_DOCKER_ABC_FOO=1');
    expect(migrated.preservedAutoNotes).toEqual([]);
  });

  test('an option that only reads like AUTO once its underscores are removed is not AUTO', () => {
    const migrated = migrateWud('WUD_TRIGGER_DOCKER_A_AU_TO=1');

    expect(migrated.content).toBe('DD_ACTION_DOCKER_A_AU_TO=1\nDD_ACTION_DOCKER_A_AUTO=true');
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });

  test('a trigger line outside any YAML entry gets an unquoted AUTO line after it', () => {
    const migrated = migrateWud('x\nWUD_TRIGGER_DOCKER_A_X=1');

    expect(migrated.content).toBe('x\nDD_ACTION_DOCKER_A_X=1\nDD_ACTION_DOCKER_A_AUTO=true');
  });

  test('the new line copies the spacing in front of the last option value', () => {
    expect(migrateWud('a:\n  WUD_TRIGGER_DOCKER_A_X:   1  ').content).toBe(
      'a:\n  DD_ACTION_DOCKER_A_X:   1  \n  DD_ACTION_DOCKER_A_AUTO:   true',
    );
    expect(migrateWud('WUD_TRIGGER_DOCKER_A_X=  1  ').content).toBe(
      'DD_ACTION_DOCKER_A_X=  1  \nDD_ACTION_DOCKER_A_AUTO=  true',
    );
  });

  test('a keep-chomped block scalar with a blank last line still gets the line after the blank', () => {
    const migrated = migrateWud('A:\n  WUD_TRIGGER_DOCKER_A_X: |+\n    foo\n    \nB: 1');

    expect(migrated.content).toBe(
      'A:\n  DD_ACTION_DOCKER_A_X: |+\n    foo\n    \n  DD_ACTION_DOCKER_A_AUTO: true\nB: 1',
    );
  });

  test('a service that merges an anchor without the trigger gets no AUTO line', () => {
    const content = [
      'x-common: &common',
      '  FOO: bar',
      'services:',
      '  a:',
      '    environment:',
      '      <<: *common',
      '      WUD_TRIGGER_DOCKER_X_Y: 1',
      '  b:',
      '    environment:',
      '      <<: *common',
    ].join('\n');

    const migrated = migrateWud(content);

    expect(migrated.content).toBe(
      [
        'x-common: &common',
        '  FOO: bar',
        'services:',
        '  a:',
        '    environment:',
        '      <<: *common',
        '      DD_ACTION_DOCKER_X_Y: 1',
        '      DD_ACTION_DOCKER_X_AUTO: true',
        '  b:',
        '    environment:',
        '      <<: *common',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });

  test('a merge that lists an anchor with the trigger and one without keeps a single AUTO line', () => {
    const content = [
      'common-a: &a',
      '  WUD_TRIGGER_DOCKER_X_Y: 1',
      'common-b: &b',
      '  FOO: 1',
      'y:',
      '  <<: [*a, *b]',
      'z:',
      '  <<: [*b, *a]',
    ].join('\n');

    const migrated = migrateWud(content);

    expect(migrated.content).toBe(
      [
        'common-a: &a',
        '  DD_ACTION_DOCKER_X_Y: 1',
        '  DD_ACTION_DOCKER_X_AUTO: true',
        'common-b: &b',
        '  FOO: 1',
        'y:',
        '  <<: [*a, *b]',
        'z:',
        '  <<: [*b, *a]',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });

  test('a map that merges itself does not stop other triggers from getting AUTO', () => {
    const migrated = migrateWud('y: &a\n  <<: *a\n  FOO: 1\nz:\n  WUD_TRIGGER_DOCKER_X_Y: 1');

    expect(migrated.content).toBe(
      'y: &a\n  <<: *a\n  FOO: 1\nz:\n  DD_ACTION_DOCKER_X_Y: 1\n  DD_ACTION_DOCKER_X_AUTO: true',
    );
  });
});

describe('WUD AUTO default in .env files', () => {
  // A quoted value runs across lines in dotenv, so the trigger-looking line inside it is text.
  // Read as YAML, that line would be a trigger of its own and get an AUTO line.
  const dotenv = (first: string) =>
    `${first}='x\nWUD_TRIGGER_DOCKER_B_X=1\ny'\nWUD_TRIGGER_DOCKER_C_X=1`;
  const migratedDotenv = (first: string) =>
    `${first}='x\nDD_ACTION_DOCKER_B_X=1\ny'\nDD_ACTION_DOCKER_C_X=1\nDD_ACTION_DOCKER_C_AUTO=true`;

  test.each([
    ['a plain first assignment', 'A'],
    ['export with a single space', 'export A'],
    ['export with a wide gap', 'export  A'],
    ['an indented first assignment', '  A'],
    ['blanks before the equals sign', 'A '],
  ])('reads %s as dotenv', (_name, first) => {
    const migrated = migrateWud(dotenv(first));

    expect(migrated.content).toBe(migratedDotenv(first));
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });

  test.each([
    ['an indented comment', '  # note\n'],
    ['a whitespace-only line', '   \n'],
  ])('reads a file that starts with %s as dotenv', (_name, lead) => {
    const migrated = migrateWud(`${lead}${dotenv('A')}`);

    expect(migrated.content).toBe(`${lead}${migratedDotenv('A')}`);
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });
});

describe('WUD AUTO default through merged anchors', () => {
  test('a source is resolved before the scopes that merge it', () => {
    // Q cannot take AUTO without changing what R inherits, so P (which merges Q) takes it
    // and O, which merges P, needs no line of its own.
    const content = [
      't: &t',
      '  WUD_TRIGGER_DOCKER_X_AUTO: false',
      'q: &q',
      '  WUD_TRIGGER_DOCKER_X_FOO: 1',
      'p: &p',
      '  <<: *q',
      'o: &o',
      '  <<: *p',
      '  WUD_TRIGGER_DOCKER_X_BAR: 1',
      'r:',
      '  <<: [*q, *t]',
    ].join('\n');

    const migrated = migrateWud(content);

    expect(migrated.content).toBe(
      [
        't: &t',
        '  DD_ACTION_DOCKER_X_AUTO: false',
        'q: &q',
        '  DD_ACTION_DOCKER_X_FOO: 1',
        'p: &p',
        '  <<: *q',
        '  DD_ACTION_DOCKER_X_AUTO: true',
        'o: &o',
        '  <<: *p',
        '  DD_ACTION_DOCKER_X_BAR: 1',
        'r:',
        '  <<: [*q, *t]',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });
});

describe('GitHub Actions owner and repo pairing', () => {
  test('a map that merges itself still pairs options of the same trigger name', () => {
    const migrated = migrateWud(
      'x: &a\n  <<: *a\n  WUD_TRIGGER_GITHUBACTIONS_A_OWNER: acme\n  WUD_TRIGGER_GITHUBACTIONS_B_REPO: ship',
    );

    expect(migrated.content).toBe(
      'x: &a\n  <<: *a\n  DD_NOTIFICATION_GITHUBDISPATCH_A_OWNER: acme\n  DD_NOTIFICATION_GITHUBDISPATCH_B_REPO: ship',
    );
  });

  test('already-migrated keys inside comments are not paired', () => {
    const content =
      '# DD_NOTIFICATION_GITHUBDISPATCH_A_OWNER=acme\n# DD_NOTIFICATION_GITHUBDISPATCH_A_REPO=ship\nWUD_SERVER_PORT=1';

    expect(migrateWud(content).content).toBe(
      '# DD_NOTIFICATION_GITHUBDISPATCH_A_OWNER=acme\n# DD_NOTIFICATION_GITHUBDISPATCH_A_REPO=ship\nDD_SERVER_PORT=1',
    );
  });

  test.each([
    [
      'export with a wide gap',
      'export  WUD_TRIGGER_GITHUBACTIONS_A_OWNER=acme\nexport  WUD_TRIGGER_GITHUBACTIONS_A_REPO=ship',
      'export  DD_NOTIFICATION_GITHUBDISPATCH_A_REPOSITORY=acme/ship',
    ],
    [
      'export',
      'export WUD_TRIGGER_GITHUBACTIONS_A_OWNER=acme\nexport WUD_TRIGGER_GITHUBACTIONS_A_REPO=ship',
      'export DD_NOTIFICATION_GITHUBDISPATCH_A_REPOSITORY=acme/ship',
    ],
    [
      'a list item with a wide gap',
      'env:\n  -    WUD_TRIGGER_GITHUBACTIONS_A_OWNER=acme\n  -    WUD_TRIGGER_GITHUBACTIONS_A_REPO=ship',
      'env:\n  -    DD_NOTIFICATION_GITHUBDISPATCH_A_REPOSITORY=acme/ship',
    ],
    [
      'quoted keys',
      'env:\n  "WUD_TRIGGER_GITHUBACTIONS_A_OWNER": acme\n  "WUD_TRIGGER_GITHUBACTIONS_A_REPO": ship',
      'env:\n  "DD_NOTIFICATION_GITHUBDISPATCH_A_REPOSITORY": acme/ship',
    ],
    [
      'a space before the colon',
      'env:\n  WUD_TRIGGER_GITHUBACTIONS_A_OWNER : acme\n  WUD_TRIGGER_GITHUBACTIONS_A_REPO : ship',
      'env:\n  DD_NOTIFICATION_GITHUBDISPATCH_A_REPOSITORY : acme/ship',
    ],
    [
      'trailing blanks',
      'WUD_TRIGGER_GITHUBACTIONS_A_OWNER=acme  \nWUD_TRIGGER_GITHUBACTIONS_A_REPO=ship\t\nWUD_X=1',
      'DD_NOTIFICATION_GITHUBDISPATCH_A_REPOSITORY=acme/ship\nDD_X=1',
    ],
  ])('pairs %s', (_name, content, expected) => {
    expect(migrateWud(content).content).toBe(expected);
  });

  test('options in separate YAML documents are not paired', () => {
    const content =
      '\nDD_NOTIFICATION_GITHUBDISPATCH_X_REPO: ship\n---\nDD_NOTIFICATION_GITHUBDISPATCH_X_OWNER=acme\n';

    expect(migrateWud(content).content).toBe(content);
  });

  test('an emptied anchor gets its empty map back even when the anchor name is reused', () => {
    const content = [
      'a1: &x',
      '  Z: 1',
      'a2: &x',
      '  DD_NOTIFICATION_GITHUBDISPATCH_X_OWNER: acme',
      'b:',
      '  <<: *x',
      '  DD_NOTIFICATION_GITHUBDISPATCH_X_REPO: ship',
      'a3: &x',
      '',
    ].join('\n');

    expect(migrateWud(content).content).toBe(
      [
        'a1: &x',
        '  Z: 1',
        'a2: &x {}',
        'b:',
        '  <<: *x',
        '  DD_NOTIFICATION_GITHUBDISPATCH_X_REPOSITORY: acme/ship',
        'a3: &x',
        '',
      ].join('\n'),
    );
  });

  test('options that merely start with OWNER or REPO are not paired', () => {
    const content =
      'env:\n  WUD_TRIGGER_GITHUBACTIONS_A_OWNER_B: acme\n  WUD_TRIGGER_GITHUBACTIONS_A_REPO_B: ship';

    expect(migrateWud(content).content).toBe(
      'env:\n  DD_NOTIFICATION_GITHUBDISPATCH_A_OWNER_B: acme\n  DD_NOTIFICATION_GITHUBDISPATCH_A_REPO_B: ship',
    );
  });
});

describe('duplicate migrated keys', () => {
  test('a dotenv file only checks the keys it actually migrates', () => {
    const migrated = migrateWud('WUD_SERVER_PORT=1\nADD_X=1\nADD_X=2\nPRE_DD_A=1\nOTHER_DD_A=2');

    expect(migrated.content).toBe('DD_SERVER_PORT=1\nADD_X=1\nADD_X=2\nPRE_DD_A=1\nOTHER_DD_A=2');
  });

  test.each([
    ['export with a wide gap', 'WUD_SERVER_PORT=1\nexport  DD_A=1\nexport  DD_A=2', 'DD_A'],
    ['spaces before the equals sign', 'WUD_SERVER_PORT=1\nDD_A=1\nDD_A =2', 'DD_A'],
    ['an indented line', 'WUD_SERVER_PORT=1\nDD_A=1\n  DD_A=2', 'DD_A'],
  ])('a dotenv duplicate is rejected: %s', (_name, content, key) => {
    expect(() => migrateWud(content)).toThrow(
      `Migration would duplicate ${key}. Reconcile these keys before migrating.`,
    );
  });

  test('assignment-looking text inside a YAML block scalar is not a duplicate', () => {
    const content =
      'services:\n  a:\n    command: |\n      DD_X=1\n      DD_X=2\n    environment:\n      - WUD_SERVER_PORT=1';

    expect(migrateWud(content).content).toBe(
      'services:\n  a:\n    command: |\n      DD_X=1\n      DD_X=2\n    environment:\n      - DD_SERVER_PORT=1',
    );
  });

  test('a collection in any document disables the dotenv scan for the whole file', () => {
    const content = 'a: 1\n---\nDD_A=1\nDD_A=2\n---\nWUD_X=1';

    expect(migrateWud(content).content).toBe('a: 1\n---\nDD_A=1\nDD_A=2\n---\nDD_X=1');
  });

  test.each([
    ['a dotted key that only ends like a label', 'my.dd.action.include'],
    ['a name that only ends like an env key', 'ADD_FOO'],
    ['a label with a suffix', 'dd.action.include.x'],
    ['an env key followed by text', 'DD_FOO bar'],
  ])('a YAML map ignores repeated keys that are not migrated keys: %s', (_name, key) => {
    const content = `labels:\n  ${key}: 1\n  ${key}: 2\n  WUD_X: 1`;

    expect(migrateWud(content).content).toBe(`labels:\n  ${key}: 1\n  ${key}: 2\n  DD_X: 1`);
  });

  test.each([
    ['an env key', 'DD_FOO'],
    ['a label', 'dd.action.include'],
  ])('a YAML map rejects a repeated migrated key: %s', (_name, key) => {
    expect(() => migrateWud(`labels:\n  ${key}: 1\n  ${key}: 2\n  WUD_X: 1`)).toThrow(
      `Migration would duplicate ${key}. Reconcile these keys before migrating.`,
    );
  });
});

describe('auto source totals', () => {
  test('sums every pass and reports a policy review when one is needed', () => {
    const migrated = migrateLegacyConfigContent(
      [
        'WUD_SERVER_PORT=1',
        'DD_TRIGGER_SLACK_A_TOKEN=x',
        'labels:',
        '  - com.centurylinklabs.watchtower.enable=true',
        '  - dd.trigger.include=slack.a',
        '  - dd.trigger.exclude=slack.a',
      ].join('\n'),
      'auto',
    );

    expect(migrated.content).toBe(
      [
        'DD_SERVER_PORT=1',
        'DD_NOTIFICATION_SLACK_A_TOKEN=x',
        'labels:',
        '  - dd.watch=true',
        '  - dd.notification.include=slack.a',
        '  - dd.notification.exclude=slack.a',
      ].join('\n'),
    );
    expect(migrated.envReplacements).toBe(2);
    expect(migrated.labelReplacements).toBe(3);
    expect(migrated.requiresTriggerPolicyReview).toBe(true);
  });

  test('asks for a policy review when only the WUD pass needs one', () => {
    const migrated = migrateLegacyConfigContent(
      'labels:\n  - wud.trigger.include=docker.a',
      'auto',
    );

    expect(migrated.requiresTriggerPolicyReview).toBe(true);
  });

  test('asks for a policy review when only the legacy trigger pass needs one', () => {
    const migrated = migrateLegacyConfigContent('labels:\n  - dd.trigger.include=docker.a', 'auto');

    expect(migrated.requiresTriggerPolicyReview).toBe(true);
    expect(migrated.labelReplacements).toBe(1);
  });

  test('asks for no policy review when nothing needs one', () => {
    const plain = migrateLegacyConfigContent('labels:\n  - wud.watch=true', 'auto');
    const exclude = migrateLegacyConfigContent('labels:\n  - wud.trigger.exclude=docker.a', 'auto');

    expect(plain.requiresTriggerPolicyReview).toBe(false);
    expect(exclude.requiresTriggerPolicyReview).toBe(false);
    expect(exclude.content).toBe('labels:\n  - dd.action.exclude=docker.a');
  });
});
