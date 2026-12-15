import { expect, test } from 'vitest';

import { migrateLegacyConfigContent } from './migrate-cli.js';

// The AUTO pass groups triggers by type and name without folding case, which is safe only because
// the key patterns accept upper case alone. A lower or mixed case type is not a trigger at all.
test('trigger keys with a lower or mixed case type are left alone and get no AUTO line', () => {
  const content = [
    'a:',
    '  WUD_TRIGGER_docker_X_URL: 1',
    '  WUD_TRIGGER_Docker_X_URL: 1',
    '  WUD_TRIGGER_DOCKer_X_URL: 1',
    '',
  ].join('\n');

  const migrated = migrateLegacyConfigContent(content, 'wud');

  expect(migrated.content).toBe(content);
  expect(migrated.preservedAutoNotes).toEqual([]);
});

test('an upper case type in one scope is grouped under one AUTO line', () => {
  const migrated = migrateLegacyConfigContent(
    'a:\n  WUD_TRIGGER_DOCKER_X_URL: 1\n  WUD_TRIGGER_DOCKER_X_CMD: 1\n',
    'wud',
  );

  expect(migrated.content).toBe(
    'a:\n  DD_ACTION_DOCKER_X_URL: 1\n  DD_ACTION_DOCKER_X_CMD: 1\n  DD_ACTION_DOCKER_X_AUTO: true\n',
  );
});

test('the innermost collection is the scope of a key nested deep in a long file', () => {
  const filler = Array.from({ length: 40 }, (_, index) => `k${index}: ${'v'.repeat(30)}`);
  const content = [
    ...filler,
    'services:',
    '  one:',
    '    environment:',
    '      WUD_TRIGGER_DOCKER_X_URL: 1',
    '  two:',
    '    environment:',
    '      WUD_TRIGGER_DOCKER_X_URL: 1',
    '',
  ].join('\n');

  const migrated = migrateLegacyConfigContent(content, 'wud');

  expect(migrated.content).toBe(
    [
      ...filler,
      'services:',
      '  one:',
      '    environment:',
      '      DD_ACTION_DOCKER_X_URL: 1',
      '      DD_ACTION_DOCKER_X_AUTO: true',
      '  two:',
      '    environment:',
      '      DD_ACTION_DOCKER_X_URL: 1',
      '      DD_ACTION_DOCKER_X_AUTO: true',
      '',
    ].join('\n'),
  );
});
