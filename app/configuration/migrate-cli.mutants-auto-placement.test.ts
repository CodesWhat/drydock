import { describe, expect, test } from 'vitest';

import { migrateLegacyConfigContent } from './migrate-cli.js';

// Pins which scope a key belongs to and where the preserved AUTO line goes, for the
// cases Stryker flagged as unverified.
function migrateWud(content: string) {
  return migrateLegacyConfigContent(content, 'wud');
}

describe('scope of a key that follows a nested map', () => {
  test('an AUTO inside a nested map does not count for a key right after it', () => {
    const migrated = migrateWud(
      [
        'x-base: &base',
        '  WUD_TRIGGER_DOCKER_LOCAL_AUTO: "false"',
        'WUD_TRIGGER_DOCKER_LOCAL_PRUNE: "true"',
        '',
      ].join('\n'),
    );

    expect(migrated.content).toBe(
      [
        'x-base: &base',
        '  DD_ACTION_DOCKER_LOCAL_AUTO: "false"',
        'DD_ACTION_DOCKER_LOCAL_PRUNE: "true"',
        'DD_ACTION_DOCKER_LOCAL_AUTO: "true"',
        '',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });
});

describe('.env files with a quote in a comment', () => {
  test('an unbalanced quote in a comment does not swallow the trigger lines after it', () => {
    const migrated = migrateWud(
      ["# NAME='broken", 'WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true', "OTHER='x'", ''].join('\n'),
    );

    expect(migrated.content).toBe(
      [
        "# NAME='broken",
        'DD_ACTION_DOCKER_LOCAL_PRUNE=true',
        'DD_ACTION_DOCKER_LOCAL_AUTO=true',
        "OTHER='x'",
        '',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });
});

describe('keep-chomped block scalars in the middle of a file', () => {
  test('the AUTO line goes after the trailing blank line of the value, not before the key', () => {
    const migrated = migrateWud(
      [
        'environment:',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: |+',
        '    true',
        '',
        '  OTHER: x',
        '',
      ].join('\n'),
    );

    expect(migrated.content).toBe(
      [
        'environment:',
        '  DD_ACTION_DOCKER_LOCAL_PRUNE: |+',
        '    true',
        '',
        '  DD_ACTION_DOCKER_LOCAL_AUTO: true',
        '  OTHER: x',
        '',
      ].join('\n'),
    );
  });
});
