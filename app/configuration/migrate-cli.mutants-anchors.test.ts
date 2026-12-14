import { describe, expect, test } from 'vitest';

import { migrateLegacyConfigContent } from './migrate-cli.js';

// Pins how an anchor emptied by the GitHub dispatch OWNER/REPO merge is restored, and that an
// empty node that was already empty is left alone. Stryker flagged both as unverified.
function migrateWud(content: string) {
  return migrateLegacyConfigContent(content, 'wud');
}

describe('restoring emptied anchors', () => {
  test('an unanchored empty value is not turned into an empty map', () => {
    // The merge drops one node pair, so the empty `k:` lands on the index an unanchored map had before.
    const migrated = migrateWud(
      [
        'a:',
        '  WUD_TRIGGER_GITHUBDISPATCH_X_OWNER: o',
        '  WUD_TRIGGER_GITHUBDISPATCH_X_REPO: r',
        'b:',
        '  k:',
        '',
      ].join('\n'),
    );

    expect(migrated.content).toBe(
      ['a:', '  DD_NOTIFICATION_GITHUBDISPATCH_X_REPOSITORY: o/r', 'b:', '  k:', ''].join('\n'),
    );
  });

  test('an anchor that was already empty stays empty rather than becoming {}', () => {
    const migrated = migrateWud(
      [
        'base: &keep',
        'svc:',
        '  WUD_TRIGGER_GITHUBDISPATCH_X_OWNER: o',
        '  WUD_TRIGGER_GITHUBDISPATCH_X_REPO: r',
        '',
      ].join('\n'),
    );

    expect(migrated.content).toBe(
      ['base: &keep', 'svc:', '  DD_NOTIFICATION_GITHUBDISPATCH_X_REPOSITORY: o/r', ''].join('\n'),
    );
  });
});
