import { describe, expect, test } from 'vitest';

import { migrateWatchtowerConfigContent } from './migrate-watchtower.js';

// Pins flow collection handling for depends-on values that Stryker flagged as unverified.

describe('depends-on inside flow collections', () => {
  test('a flow sequence holding a single-pair entry is walked without failing', () => {
    const result = migrateWatchtowerConfigContent(
      'x: [a: b, com.centurylinklabs.watchtower.depends-on=/db , /web]\n',
    );

    expect(result.content).toBe('x: [a: b, dd.depends_on=db , /web]\n');
    expect(result.labelReplacements).toBe(1);
  });

  test('a flow mapping that repeats the depends-on key rewrites both entries', () => {
    const result = migrateWatchtowerConfigContent(
      'x: {com.centurylinklabs.watchtower.depends-on: /db, com.centurylinklabs.watchtower.depends-on: /web}\n',
    );

    expect(result.content).toBe('x: {dd.depends_on: db, dd.depends_on: web}\n');
    expect(result.labelReplacements).toBe(2);
  });
});
