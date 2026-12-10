import { describe, expect, test } from 'vitest';

import { migrateWatchtowerConfigContent } from './migrate-watchtower.js';

const DEPENDS = 'com.centurylinklabs.watchtower.depends-on';
const GUIDE = '/docs/guides/migrating-from-watchtower';
const HOOKS = '/docs/configuration/hooks';

function migrate(content: string) {
  return migrateWatchtowerConfigContent(content);
}

function noteFor(key: string) {
  const result = migrate(`x: com.centurylinklabs.watchtower.${key}`);
  expect(result.notes).toHaveLength(1);
  return result;
}

describe('manual notes', () => {
  test('monitor-only note is exact, manual and points at the guide', () => {
    const result = noteFor('monitor-only');
    expect(result.manualItems).toBe(1);
    expect(result.notes[0]).toBe(
      `com.centurylinklabs.watchtower.monitor-only has no single drydock label, so it was left as is. To keep a container watch-only, leave it out of dd.action.auto and dd.action.include when the action runs with AUTO=onauto or oninclude, or set dd.action.exclude=<your action>. See ${GUIDE}.`,
    );
  });

  test('scope note is exact, manual and points at the guide', () => {
    const result = noteFor('scope');
    expect(result.manualItems).toBe(1);
    expect(result.notes[0]).toBe(
      `com.centurylinklabs.watchtower.scope has no equal because drydock has no instance scopes. Turn off watch-by-default and label containers with dd.watch=true, or run a dedicated watcher. See ${GUIDE}.`,
    );
  });

  test('an unknown label gets the generic note', () => {
    const result = noteFor('no-pull');
    expect(result.manualItems).toBe(1);
    expect(result.notes[0]).toBe(
      `com.centurylinklabs.watchtower.no-pull has no drydock equal and was left as is. See ${GUIDE}.`,
    );
  });

  test('an env variable note names the variable and points at the guide', () => {
    const result = migrate('WATCHTOWER_POLL_INTERVAL=30');
    expect(result.manualItems).toBe(1);
    expect(result.notes).toEqual([
      `WATCHTOWER_POLL_INTERVAL has no drydock rewrite because it configures the watchtower service that drydock replaces. See ${GUIDE} for the matching DD_WATCHER_*, DD_ACTION_* and DD_NOTIFICATION_* settings.`,
    ]);
    expect(result.content).toBe('WATCHTOWER_POLL_INTERVAL=30');
  });

  test.each([
    'lifecycle.pre-check',
    'lifecycle-hooks',
    'timeout',
    'stop-timeout',
    'lifecycle.pre-update-timeout',
    'a.timeout',
  ])('%s gets the lifecycle note', (key) => {
    const result = noteFor(key);
    expect(result.manualItems).toBe(1);
    expect(result.notes[0]).toBe(
      `com.centurylinklabs.watchtower.${key} has no equal. Watchtower ran lifecycle commands inside the target container, while dd.hook.pre and dd.hook.post run inside the drydock container, are off unless DD_HOOKS_ENABLED=true, and are checked against a command allowlist. See ${HOOKS}.`,
    );
  });

  test.each(['timeout-extra', 'xtimeout', 'timeouts', 'pre-lifecycle', 'stop_timeout'])(
    '%s only gets the generic note',
    (key) => {
      const result = noteFor(key);
      expect(result.notes[0]).toBe(
        `com.centurylinklabs.watchtower.${key} has no drydock equal and was left as is. See ${GUIDE}.`,
      );
    },
  );

  test('the depends-on advisory is not manual and is reported once per file', () => {
    const result = migrate(`a: ${DEPENDS}=/x\nb: ${DEPENDS}=/y`);
    expect(result.manualItems).toBe(0);
    expect(result.notes).toHaveLength(1);
    expect(
      result.notes[0].startsWith('com.centurylinklabs.watchtower.depends-on was converted'),
    ).toBe(true);
    expect(result.labelReplacements).toBe(2);
    expect(result.convertedItems).toBe(2);
  });

  test('a repeated manual label counts once', () => {
    const result = migrate(
      'a: com.centurylinklabs.watchtower.scope\nb: com.centurylinklabs.watchtower.scope',
    );
    expect(result.manualItems).toBe(1);
    expect(result.notes).toHaveLength(1);
  });
});

describe('depends-on value normalization', () => {
  test.each([
    ['slashes and spaces around commas', `${DEPENDS}=/a , /b ,/c`, 'dd.depends_on=a,b,c'],
    ['no spaces', `${DEPENDS}=/a,/b,/c`, 'dd.depends_on=a,b,c'],
    ['a space after commas', `${DEPENDS}=/a, /b, /c`, 'dd.depends_on=a,b,c'],
    ['repeated leading slashes', `${DEPENDS}=//a,///b`, 'dd.depends_on=a,b'],
    ['an inner slash survives', `${DEPENDS}=/a,/b/c`, 'dd.depends_on=a,b/c'],
    ['an inner slash without a leading one survives', `${DEPENDS}=a,b/c`, 'dd.depends_on=a,b/c'],
    ['a single name', `${DEPENDS}=/only`, 'dd.depends_on=only'],
    ['a colon separator', `${DEPENDS}: /a, /b`, 'dd.depends_on: a,b'],
    ['spaces around the equals', `${DEPENDS} = /a`, 'dd.depends_on = a'],
    ['spaces around a colon', `${DEPENDS}  :   /a`, 'dd.depends_on  :   a'],
  ])('%s', (_name, input, expected) => {
    expect(migrate(input).content).toBe(expected);
  });

  test('quoted values keep their quotes, inner and outer whitespace', () => {
    expect(migrate(`${DEPENDS}: " /a , /b "`).content).toBe('dd.depends_on: " a,b "');
    expect(migrate(`${DEPENDS}: '//a,/b/c'`).content).toBe("dd.depends_on: 'a,b/c'");
  });

  test('a quoted value stops at the closing quote', () => {
    expect(migrate(`${DEPENDS}: "/a" trailing`).content).toBe('dd.depends_on: "a" trailing');
  });

  test('a bare value stops at whitespace that is not followed by a comma', () => {
    expect(migrate(`${DEPENDS}=/a /b`).content).toBe('dd.depends_on=a /b');
  });

  test('a key without an inline value never reaches into later lines', () => {
    const input = ['labels:', `  - ${DEPENDS}`, '  - other=/keep, /me', 'next: /x'].join('\n');
    expect(migrate(input).content).toBe(
      ['labels:', '  - dd.depends_on', '  - other=/keep, /me', 'next: /x'].join('\n'),
    );
  });

  test('a key followed by a newline then a colon line is left alone', () => {
    const input = `${DEPENDS}\nfoo: /bar, /baz`;
    expect(migrate(input).content).toBe('dd.depends_on\nfoo: /bar, /baz');
  });
});

describe('flow collections', () => {
  test('a quoted key in a flow map keeps the next entry intact', () => {
    const input = `{"${DEPENDS}": /a, other: /x}`;
    expect(migrate(input).content).toBe('{"dd.depends_on": a, other: /x}');
  });

  test('a bare key in a flow map keeps the next entry intact', () => {
    const input = `{${DEPENDS}: /a, other: /x}`;
    expect(migrate(input).content).toBe('{dd.depends_on: a, other: /x}');
  });

  test('a single-quoted key in a flow map keeps the next entry intact', () => {
    const input = `{'${DEPENDS}': "/a, /b", other: "/x"}`;
    expect(migrate(input).content).toBe(`{'dd.depends_on': "a,b", other: "/x"}`);
  });

  test('flow sequence items stay separate', () => {
    const input = `[${DEPENDS}=/a, ${DEPENDS}=/b, plain]`;
    expect(migrate(input).content).toBe('[dd.depends_on=a, dd.depends_on=b, plain]');
  });

  test('a flow map key other than depends-on does not shift later conversions', () => {
    const input = `{plain: /p, "${DEPENDS}": /a, other: /x}`;
    expect(migrate(input).content).toBe('{plain: /p, "dd.depends_on": a, other: /x}');
  });

  test('duplicate depends-on keys in one flow map are each converted', () => {
    const input = `{${DEPENDS}: /a, ${DEPENDS}: /b}`;
    expect(migrate(input).content).toBe('{dd.depends_on: a, dd.depends_on: b}');
  });

  test('duplicate depends-on keys in a block map are each converted', () => {
    const input = `labels:\n  ${DEPENDS}: /a\n  ${DEPENDS}: /b\n`;
    expect(migrate(input).content).toBe('labels:\n  dd.depends_on: a\n  dd.depends_on: b\n');
  });

  test('several YAML documents are scanned independently', () => {
    const input = `{${DEPENDS}: /a, o: /x}\n---\n{${DEPENDS}: /b, o: /y}`;
    expect(migrate(input).content).toBe(
      '{dd.depends_on: a, o: /x}\n---\n{dd.depends_on: b, o: /y}',
    );
  });
});

describe('enable', () => {
  test('is renamed with no note and no manual item', () => {
    const result = migrate('com.centurylinklabs.watchtower.enable=true');
    expect(result.content).toBe('dd.watch=true');
    expect(result.notes).toEqual([]);
    expect(result.manualItems).toBe(0);
    expect(result.labelReplacements).toBe(1);
  });

  test('a match inside a longer identifier is left alone', () => {
    const input = 'x.com.centurylinklabs.watchtower.enable=true';
    const result = migrate(input);
    expect(result.content).toBe(input);
    expect(result.notes).toEqual([]);
  });
});
