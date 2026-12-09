import { describe, expect, test } from 'vitest';

import { migrateLegacyConfigContent } from './migrate-cli.js';

// Pins trigger label and env key rewriting that Stryker flagged as untested. Each case states
// the exact migrated output plus whether the result asks for a policy review or a manual check.
function migrateWud(content: string) {
  return migrateLegacyConfigContent(content, 'wud');
}

describe('WUD OIDC option renames are anchored to the whole key', () => {
  test('renames only keys that are exactly AUTH_OIDC_<name>_<option>', () => {
    const migrated = migrateWud(
      [
        'WUD_AUTH_OIDC_X_RWGROUP_EXTRA=1',
        'WUD_FOO_AUTH_OIDC_X_RWGROUP=2',
        'WUD_AUTH_OIDC_X_RWGROUP__FILE=/run/group',
        'WUD_AUTH_OIDC_X_ROGROUP=3',
      ].join('\n'),
    );

    expect(migrated.content).toBe(
      [
        'DD_AUTH_OIDC_X_RWGROUP_EXTRA=1',
        'DD_FOO_AUTH_OIDC_X_RWGROUP=2',
        'DD_AUTH_OIDC_X_OPERATORGROUP__FILE=/run/group',
        'DD_AUTH_OIDC_X_VIEWERGROUP=3',
      ].join('\n'),
    );
    expect(migrated.envReplacements).toBe(4);
  });
});

describe('structural label values', () => {
  test('a list marker followed by several spaces still counts as a YAML list item', () => {
    const migrated = migrateWud('labels:\n  -   wud.trigger.include: slack.a');

    expect(migrated.content).toBe('labels:\n  -   dd.notification.include: slack.a');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('a value that cannot be classified stays a dd.action fallback and is flagged', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include: docker.a,$X');

    expect(migrated.content).toBe('labels:\n  dd.action.include: docker.a,$X');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('a trailing line-continuation backslash does not stop the value from being read', () => {
    const bare = migrateWud('labels:\n  - wud.trigger.include=slack.a \\\n    more');
    const spaced = migrateWud('labels:\n  - wud.trigger.include=slack.a \\ \n    more');

    expect(bare.content).toBe('labels:\n  - dd.notification.include=slack.a \\\n    more');
    expect(bare.hasUnclassifiedTriggerLabels).toBe(false);
    expect(spaced.content).toBe('labels:\n  - dd.notification.include=slack.a \\ \n    more');
    expect(spaced.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('an empty value reports nothing unclassified, a blank-only one neither', () => {
    for (const content of [
      'x:\n  wud.trigger.include',
      'x:\n  wud.trigger.include:',
      'x:\n  wud.trigger.include ',
    ]) {
      const migrated = migrateWud(content);
      expect(migrated.content).toBe(content.replace('wud.trigger', 'dd.action'));
      expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
      expect(migrated.requiresTriggerPolicyReview).toBe(false);
    }
  });

  test('a key with a stray value but no separator is kept verbatim and flagged', () => {
    const migrated = migrateWud('x:\n  wud.trigger.include foo');

    expect(migrated.content).toBe('x:\n  dd.action.include foo');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('a bare entry starting with a dot is untyped and goes to both categories', () => {
    const migrated = migrateWud('x:\n  wud.trigger.include=.foo');

    expect(migrated.content).toBe('x:\n  dd.action.include=.foo\n  dd.notification.include=.foo');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });
});

describe('docker run labels', () => {
  test('two categories become two --label flags, keeping the original spacing', () => {
    const migrated = migrateWud('docker run --label wud.trigger.include=docker.a,slack.b  img');

    expect(migrated.content).toBe(
      'docker run --label dd.action.include=docker.a --label dd.notification.include=slack.b  img',
    );
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
    expect(migrated.requiresTriggerPolicyReview).toBe(false);
  });

  test('a value followed by more of the command is still classified', () => {
    const migrated = migrateWud('docker run --label wud.trigger.include=slack.a --other');

    expect(migrated.content).toBe('docker run --label dd.notification.include=slack.a --other');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
    expect(migrated.requiresTriggerPolicyReview).toBe(true);
  });

  test('a value followed by another quoted argument is classified from the unquoted value', () => {
    const migrated = migrateWud('docker run --label wud.trigger.include=slack.a -e "A=1" img');

    expect(migrated.content).toBe(
      'docker run --label dd.notification.include=slack.a -e "A=1" img',
    );
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test.each([
    ['a shell variable', 'docker run --label wud.trigger.include=$X img'],
    ['a trailing shell variable', 'docker run --label wud.trigger.include=docker.a$X img'],
  ])('%s makes the value unreadable', (_name, content) => {
    const migrated = migrateWud(content);

    expect(migrated.content).toBe(content.replace('wud.trigger', 'dd.action'));
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('a label flag that belongs to another option does not classify a later key', () => {
    const migrated = migrateWud('docker run --label foo=bar --env wud.trigger.include=slack.a');

    expect(migrated.content).toBe('docker run --label foo=bar --env dd.action.include=slack.a');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('the flag may be followed by several spaces', () => {
    expect(migrateWud('docker run --label  wud.trigger.include=slack.a img').content).toBe(
      'docker run --label  dd.notification.include=slack.a img',
    );
    expect(migrateWud('docker run -l  wud.trigger.include=slack.a img').content).toBe(
      'docker run -l  dd.notification.include=slack.a img',
    );
  });

  test('a comma earlier in the command does not make the label a flow map entry', () => {
    const migrated = migrateWud('docker run -e A=b, c --label wud.trigger.include=slack.a img');

    expect(migrated.content).toBe(
      'docker run -e A=b, c --label dd.notification.include=slack.a img',
    );
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('a quoted flag value with a shell variable is left as the fallback', () => {
    const migrated = migrateWud('docker run --label "wud.trigger.include=docker.a,$X" img');

    expect(migrated.content).toBe('docker run --label "dd.action.include=docker.a,$X" img');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('a quoted flag value is split per category', () => {
    const migrated = migrateWud('docker run --label "wud.trigger.include=slack.a,docker.a" img');

    expect(migrated.content).toBe(
      'docker run --label "dd.action.include=docker.a" --label "dd.notification.include=slack.a" img',
    );
    expect(migrated.requiresTriggerPolicyReview).toBe(false);
  });

  test('a quoted value after the equals sign is split per category', () => {
    const migrated = migrateWud('docker run --label wud.trigger.include="slack.a, docker.b" img');

    expect(migrated.content).toBe(
      'docker run --label dd.action.include="docker.b" --label dd.notification.include="slack.a" img',
    );
  });

  test('a quoted value glued to more text is left as the fallback', () => {
    const migrated = migrateWud('docker run --label wud.trigger.include="slack.a, docker.b"x img');

    expect(migrated.content).toBe('docker run --label dd.action.include="slack.a, docker.b"x img');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('the policy review request survives from a later label on the same line', () => {
    const migrated = migrateWud(
      'docker run --label wud.trigger.exclude=docker.a --label wud.trigger.include=docker.b img',
    );

    expect(migrated.content).toBe(
      'docker run --label dd.action.exclude=docker.a --label dd.action.include=docker.b img',
    );
    expect(migrated.labelReplacements).toBe(2);
    expect(migrated.requiresTriggerPolicyReview).toBe(true);
  });

  test('an unreadable first label does not hide a second label behind it', () => {
    const migrated = migrateWud(
      'docker run --label wud.trigger.include=#x" --label wud.trigger.include=slack.b',
    );

    // The fallback rescans what follows as a shell command, where a leading # starts a comment.
    expect(migrated.content).toBe(
      'docker run --label dd.action.include=#x" --label wud.trigger.include=slack.b',
    );
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
    expect(migrated.labelReplacements).toBe(1);
  });
});

describe('what counts as a docker run command', () => {
  // `echo` is not a shell command prefix, so the quoted # in these lines reads as a YAML comment.
  test('a line that is not a docker command treats a quoted # as a comment', () => {
    const content = 'echo -e "A # b" --label wud.trigger.include=slack.a img';

    expect(migrateWud(content).content).toBe(content);
    expect(migrateWud(content).labelReplacements).toBe(0);
  });

  test.each([
    ['leading indent', '  docker run'],
    ['several env assignments', 'env A=1 B=2 docker run'],
    ['wide gap after env', 'env  A=1 docker run'],
    ['wide gap after the assignments', 'env A=1  docker run'],
    ['sudo with a wide gap', 'sudo  docker run'],
    ['sudo', 'sudo docker run'],
    ['the container subcommand', 'docker container run'],
    ['a wide gap before container', 'docker  container run'],
    ['a wide gap before run', 'docker  run'],
    ['a continuation line that starts with a flag', '  -e'],
    ['a plain docker run', 'docker run'],
  ])('%s is read as a shell command', (_name, command) => {
    const migrated = migrateWud(`${command} "A # b" --label wud.trigger.include=slack.a img`);

    expect(migrated.content).toBe(`${command} "A # b" --label dd.notification.include=slack.a img`);
    expect(migrated.labelReplacements).toBe(1);
  });

  test('an unterminated quote swallows a # that follows it', () => {
    expect(migrateWud('docker run -e "X # y --label wud.trigger.include=slack.a img').content).toBe(
      'docker run -e "X # y --label dd.notification.include=slack.a img',
    );
    expect(migrateWud("docker run -e 'X # y --label wud.trigger.include=slack.a img").content).toBe(
      "docker run -e 'X # y --label dd.notification.include=slack.a img",
    );
  });

  test('a # that starts a shell comment hides the labels after it', () => {
    const migrated = migrateWud(
      'docker run --label wud.trigger.include=slack.a # --label wud.trigger.include=slack.b',
    );

    expect(migrated.content).toBe(
      'docker run --label dd.notification.include=slack.a # --label wud.trigger.include=slack.b',
    );
    expect(migrated.labelReplacements).toBe(1);
  });
});

describe('flow map labels', () => {
  test.each([
    [
      'no space after the brace',
      'labels: {wud.trigger.include: slack.a}',
      'labels: {dd.notification.include: slack.a}',
    ],
    [
      'several spaces after the brace',
      'labels: {  wud.trigger.include: slack.a}',
      'labels: {  dd.notification.include: slack.a}',
    ],
    [
      'no space after a comma',
      'labels: { a: b,wud.trigger.include: slack.a }',
      'labels: { a: b,dd.notification.include: slack.a }',
    ],
    [
      'a value that ends the line',
      'labels: { wud.trigger.include: slack.a\n}',
      'labels: { dd.notification.include: slack.a\n}',
    ],
    [
      'a value with trailing blanks',
      'labels: { wud.trigger.include: slack.a   \n}',
      'labels: { dd.notification.include: slack.a   \n}',
    ],
  ])('%s', (_name, content, expected) => {
    const migrated = migrateWud(content);

    expect(migrated.content).toBe(expected);
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('an equals separator is not a flow map entry', () => {
    const migrated = migrateWud('labels: { wud.trigger.include=slack.a }');

    expect(migrated.content).toBe('labels: { dd.action.include=slack.a }');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('a quoted value with entries of one category keeps them joined by commas', () => {
    const migrated = migrateWud('labels: { wud.trigger.include: "docker.a,docker.b" }');

    expect(migrated.content).toBe('labels: { dd.action.include: "docker.a,docker.b" }');
    expect(migrated.requiresTriggerPolicyReview).toBe(true);
  });

  test('a quoted include with both categories needs no policy review', () => {
    const migrated = migrateWud('labels: { wud.trigger.include: "docker.a,slack.b" }');

    expect(migrated.content).toBe(
      'labels: { dd.action.include: "docker.a", dd.notification.include: "slack.b" }',
    );
    expect(migrated.requiresTriggerPolicyReview).toBe(false);
  });

  test('an exclude never asks for a policy review', () => {
    const single = migrateWud('labels: { wud.trigger.exclude: "slack.b" }');
    const both = migrateWud('labels: { wud.trigger.exclude: "docker.a,slack.b" }');

    expect(single.content).toBe('labels: { dd.notification.exclude: "slack.b" }');
    expect(single.requiresTriggerPolicyReview).toBe(false);
    expect(both.content).toBe(
      'labels: { dd.action.exclude: "docker.a", dd.notification.exclude: "slack.b" }',
    );
    expect(both.requiresTriggerPolicyReview).toBe(false);
  });

  test('several entries in one map are all rewritten and the include still asks for a review', () => {
    const migrated = migrateWud(
      'labels: { wud.trigger.include: slack.a, wud.trigger.exclude: docker.a }',
    );

    expect(migrated.content).toBe(
      'labels: { dd.notification.include: slack.a, dd.action.exclude: docker.a }',
    );
    expect(migrated.labelReplacements).toBe(2);
    expect(migrated.requiresTriggerPolicyReview).toBe(true);
  });
});

describe('multi-line plain label values', () => {
  test('a trailing comment stops the continuation fold', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include: docker.a # c\n    slack.b');

    expect(migrated.content).toBe('labels:\n  dd.action.include: docker.a # c\n    slack.b');
  });

  test('a whitespace-only line ends the continuation', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include: docker.a\n      \n    slack.b');

    expect(migrated.content).toBe('labels:\n  dd.action.include: docker.a\n      \n    slack.b');
  });

  test('a continuation on the next line is joined to the value', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include:\n    docker.a');

    expect(migrated.content).toBe('labels:\n  dd.action.include: docker.a');
  });

  test('a block scalar value is not folded into one line', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include: |\n    docker.a');

    expect(migrated.content).toBe('labels:\n  dd.action.include: |\n    docker.a');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('a quoted value is not folded into one line', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include: "docker.a,\n    slack.b"');

    expect(migrated.content).toBe('labels:\n  dd.action.include: "docker.a,\n    slack.b"');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('folded lines are joined with exactly one space', () => {
    // The folded text is one value, so the classifier reads it as a single entry.
    const migrated = migrateWud('labels:\n  wud.trigger.include: docker.a \n      slack.b');

    expect(migrated.content).toBe('labels:\n  dd.notification.include: docker.a slack.b');
  });

  test('a comma-separated value continued on the next line splits per category', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include: docker.a,\n    slack.b');

    expect(migrated.content).toBe(
      'labels:\n  dd.action.include: docker.a\n  dd.notification.include: slack.b',
    );
  });

  test.each([
    ['a list item with a wide gap', '  -  wud.trigger.include'],
    ['a list item', '  - wud.trigger.include'],
    ['a quoted key', '  "wud.trigger.include"'],
    ['a space before the colon', '  wud.trigger.include '],
  ])('%s still folds its continuation line', (_name, key) => {
    const separator = ': ';
    const migrated = migrateWud(`labels:\n${key}${separator}docker.a,\n         slack.b`);

    expect(migrated.content).toBe(
      `labels:\n${key.replace('wud.trigger.include', 'dd.action.include')}${separator}docker.a\n${key.replace('wud.trigger.include', 'dd.notification.include')}${separator}slack.b`,
    );
  });

  test('a key that is not at the start of its line is not folded', () => {
    const migrated = migrateWud('echo wud.trigger.include: docker.a,\n  slack.b');

    expect(migrated.content).toBe('echo dd.action.include: docker.a,\n  slack.b');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
  });

  test('spacing around a single-line value is preserved', () => {
    expect(migrateWud('labels:\n  wud.trigger.include:    docker.a').content).toBe(
      'labels:\n  dd.action.include:    docker.a',
    );
    expect(migrateWud('labels:\n  wud.trigger.include:docker.a').content).toBe(
      'labels:\n  dd.action.include:docker.a',
    );
  });
});

describe('trigger label separators stay on their own line', () => {
  test('an empty YAML map value does not read the next line as its value', () => {
    const migrated = migrateWud('labels:\n  wud.trigger.include:\n  dd.watch: slack.n\n');

    expect(migrated.content).toBe('labels:\n  dd.action.include:\n  dd.watch: slack.n\n');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('an empty list item value does not read the next line as its value', () => {
    const migrated = migrateWud('labels:\n  - wud.trigger.include=\n  - foo=slack.n\n');

    expect(migrated.content).toBe('labels:\n  - dd.action.include=\n  - foo=slack.n\n');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('an empty value in a .env style line does not read the next line as its value', () => {
    const migrated = migrateWud('wud.trigger.include=\nOTHER=slack.n\n');

    expect(migrated.content).toBe('dd.action.include=\nOTHER=slack.n\n');
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('a key with no separator does not pick one up from the next line', () => {
    const migrated = migrateWud('labels:\n  - wud.trigger.include\n  - =slack.n\n');

    expect(migrated.content).toBe('labels:\n  - dd.action.include\n  - =slack.n\n');
  });

  test('an env key does not take its = from the next line', () => {
    expect(migrateWud('WUD_WATCHER_LOCAL_HOST\n=localhost\n').content).toBe(
      'WUD_WATCHER_LOCAL_HOST\n=localhost\n',
    );
    expect(migrateWud('  - "WUD_WATCHER_LOCAL_HOST"\n  - =x\n').content).toBe(
      '  - "WUD_WATCHER_LOCAL_HOST"\n  - =x\n',
    );
  });
});
