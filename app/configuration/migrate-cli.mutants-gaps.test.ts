import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { migrateLegacyConfigContent, runConfigMigrateCommandIfRequested } from './migrate-cli.js';

// Pins the file format detection, YAML scope handling and AUTO copying that Stryker flagged as
// unverified. Expected outputs are the full migrated text.
const wud = (content: string, format?: 'yaml' | 'dotenv') =>
  migrateLegacyConfigContent(content, 'wud', format);

const NOTE_COPY =
  "Set AUTO=false on an environment that merges action trigger docker.l. It had that AUTO from another source, and the AUTO=true added for the trigger's other environments would have replaced it.";

// B sits inside the quoted value of A when the file is read as dotenv, and is a trigger of its
// own when it is read as YAML.
const QUOTED_BLOCK = "A='x\nWUD_TRIGGER_DOCKER_B_X=1\ny'\nWUD_TRIGGER_DOCKER_C_X=1";
const AS_DOTENV =
  "A='x\nDD_ACTION_DOCKER_B_X=1\ny'\nDD_ACTION_DOCKER_C_X=1\nDD_ACTION_DOCKER_C_AUTO=true";
const AS_YAML =
  "A='x\nDD_ACTION_DOCKER_B_X=1\nDD_ACTION_DOCKER_B_AUTO=true\ny'\nDD_ACTION_DOCKER_C_X=1\nDD_ACTION_DOCKER_C_AUTO=true";

describe('how the format of a file is decided', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-migrate-gaps-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function migrateFile(name: string, content: string) {
    fs.writeFileSync(path.join(tempDir, name), content, 'utf-8');
    const code = runConfigMigrateCommandIfRequested(
      ['config', 'migrate', '--source', 'wud', '--file', name],
      { cwd: tempDir, io: { out: () => undefined, err: () => undefined } },
    );
    expect(code).toBe(0);
    return fs.readFileSync(path.join(tempDir, name), 'utf-8');
  }

  test.each([['.env'], ['docker.env'], ['env'], ['.env.local'], ['a.env.example'], ['a.yml.env']])(
    '%s is a .env file even when the content does not open with an assignment',
    (name) => {
      expect(migrateFile(name, `hello\n${QUOTED_BLOCK}`)).toBe(`hello\n${AS_DOTENV}`);
    },
  );

  test.each([['.envrc'], ['myenv'], ['environment.txt'], ['env.d/config']])(
    '%s is not named like a .env file, so the content decides',
    (name) => {
      fs.mkdirSync(path.join(tempDir, 'env.d'), { recursive: true });
      expect(migrateFile(name, `hello\n${QUOTED_BLOCK}`)).toBe(`hello\n${AS_YAML}`);
    },
  );

  test.each([['a.yml'], ['a.yaml'], ['A.YML'], ['b.Yaml']])(
    '%s is read as YAML even when the content opens with an assignment',
    (name) => {
      expect(migrateFile(name, QUOTED_BLOCK)).toBe(AS_YAML);
    },
  );

  test.each([['a.yml.bak'], ['a.yamlx'], ['a.txt']])(
    '%s is not a YAML name, so an opening assignment makes it a .env file',
    (name) => {
      expect(migrateFile(name, QUOTED_BLOCK)).toBe(AS_DOTENV);
    },
  );
});

describe('how content decides the format when the name does not', () => {
  test('a file that does not open with an assignment is YAML even if assignments follow', () => {
    expect(wud(`hello\n${QUOTED_BLOCK}`).content).toBe(`hello\n${AS_YAML}`);
  });

  test('a file that opens with an assignment is a .env file', () => {
    expect(wud(QUOTED_BLOCK).content).toBe(AS_DOTENV);
  });

  test('a quoted value with an escaped blank runs to its closing quote', () => {
    expect(wud('A="x\\ \nWUD_TRIGGER_DOCKER_B_X=1\ny"\nWUD_TRIGGER_DOCKER_C_X=1').content).toBe(
      'A="x\\ \nDD_ACTION_DOCKER_B_X=1\ny"\nDD_ACTION_DOCKER_C_X=1\nDD_ACTION_DOCKER_C_AUTO=true',
    );
  });

  test('a known format wins over what the content looks like', () => {
    expect(wud(`hello\n${QUOTED_BLOCK}`, 'dotenv').content).toBe(`hello\n${AS_DOTENV}`);
    expect(wud(QUOTED_BLOCK, 'yaml').content).toBe(AS_YAML);
  });

  const nested = ['s1:', '  WUD_TRIGGER_DOCKER_B_X: 1', 's2:', '  WUD_TRIGGER_DOCKER_B_X: 1'];
  const nestedYaml = [
    's1:',
    '  DD_ACTION_DOCKER_B_X: 1',
    '  DD_ACTION_DOCKER_B_AUTO: true',
    's2:',
    '  DD_ACTION_DOCKER_B_X: 1',
    '  DD_ACTION_DOCKER_B_AUTO: true',
  ];

  test('a first line that reads as an assignment is still YAML when a map comes out of it', () => {
    // As a .env file both nested maps would be one scope and share a single AUTO line.
    expect(wud(['A=1: a', ...nested, ''].join('\n')).content).toBe(
      ['A=1: a', ...nestedYaml, ''].join('\n'),
    );
  });

  test('one document that is a map is enough to read the file as YAML', () => {
    expect(wud(['A=1: a', ...nested, '---', 'z', ''].join('\n')).content).toBe(
      ['A=1: a', ...nestedYaml, '---', 'z', ''].join('\n'),
    );
  });

  test('a map with a duplicate key still counts as YAML', () => {
    expect(wud(['A=1: a', 'A=1: b', ...nested, ''].join('\n')).content).toBe(
      ['A=1: a', 'A=1: b', ...nestedYaml, ''].join('\n'),
    );
  });
});

describe('merge keys and extension maps', () => {
  test('a quoted << key is an ordinary key and merges nothing', () => {
    expect(
      wud(
        [
          'a: &a',
          '  WUD_TRIGGER_DOCKER_X_AUTO: false',
          'b:',
          '  "<<": *a',
          '  WUD_TRIGGER_DOCKER_X_URL: 1',
          '',
        ].join('\n'),
      ).content,
    ).toBe(
      [
        'a: &a',
        '  DD_ACTION_DOCKER_X_AUTO: false',
        'b:',
        '  "<<": *a',
        '  DD_ACTION_DOCKER_X_URL: 1',
        '  DD_ACTION_DOCKER_X_AUTO: true',
        '',
      ].join('\n'),
    );
  });

  const withAnchor = (key: string, consumers: string[] = []) =>
    [
      'shared: &shared',
      '  WUD_TRIGGER_DOCKER_L_AUTO: false',
      `${key}: &aenv`,
      '  WUD_TRIGGER_DOCKER_L_PRUNE: 1',
      'b:',
      '  <<: [*aenv, *shared]',
      ...consumers,
      '',
    ].join('\n');

  test('a top-level map not named x- is an environment that can take the AUTO line', () => {
    const migrated = wud(withAnchor('aenv'));

    expect(migrated.content).toBe(
      [
        'shared: &shared',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        'aenv: &aenv',
        '  DD_ACTION_DOCKER_L_PRUNE: 1',
        '  DD_ACTION_DOCKER_L_AUTO: true',
        'b:',
        '  <<: [*aenv, *shared]',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        '',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toHaveLength(2);
    expect(migrated.preservedAutoNotes).toContain(NOTE_COPY);
  });

  test('a top-level x- map only matters through the environments that merge it', () => {
    const migrated = wud(withAnchor('x-aenv'));

    expect(migrated.content).toBe(
      [
        'shared: &shared',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        'x-aenv: &aenv',
        '  DD_ACTION_DOCKER_L_PRUNE: 1',
        'b:',
        '  <<: [*aenv, *shared]',
        '',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toEqual([]);
  });

  test('a consumer that cannot take a line of its own does not keep the anchor from taking it', () => {
    // The merge key of c is not at the start of its line, so c has nowhere to put a copy.
    const migrated = wud(withAnchor('aenv', ['c:', '  - <<: *aenv']));

    expect(migrated.content).toBe(
      [
        'shared: &shared',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        'aenv: &aenv',
        '  DD_ACTION_DOCKER_L_PRUNE: 1',
        '  DD_ACTION_DOCKER_L_AUTO: true',
        'b:',
        '  <<: [*aenv, *shared]',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        'c:',
        '  - <<: *aenv',
        '',
      ].join('\n'),
    );
  });

  test('every environment that was given a copy counts as supplied for the ones after it', () => {
    const migrated = wud(
      [
        'shared: &shared',
        '  WUD_TRIGGER_DOCKER_L_AUTO: false',
        'aenv1: &aenv1',
        '  WUD_TRIGGER_DOCKER_L_PRUNE: 1',
        'aenv2: &aenv2',
        '  WUD_TRIGGER_DOCKER_L_PRUNE: 1',
        'b1:',
        '  <<: [*aenv1, *shared]',
        'b2:',
        '  <<: [*aenv2, *shared]',
        '',
      ].join('\n'),
    );

    expect(migrated.content).toBe(
      [
        'shared: &shared',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        'aenv1: &aenv1',
        '  DD_ACTION_DOCKER_L_PRUNE: 1',
        '  DD_ACTION_DOCKER_L_AUTO: true',
        'aenv2: &aenv2',
        '  DD_ACTION_DOCKER_L_PRUNE: 1',
        '  DD_ACTION_DOCKER_L_AUTO: true',
        'b1:',
        '  <<: [*aenv1, *shared]',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        'b2:',
        '  <<: [*aenv2, *shared]',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        '',
      ].join('\n'),
    );
    expect(migrated.preservedAutoNotes).toHaveLength(4);
  });
});

describe('the AUTO value that an environment keeps', () => {
  const shadow = (autoLine: string) =>
    [
      'shared: &shared',
      `  WUD_TRIGGER_DOCKER_L_AUTO:${autoLine}`,
      'aenv: &aenv',
      '  WUD_TRIGGER_DOCKER_L_PRUNE: 1',
      'b:',
      '  <<: [*aenv, *shared]',
      '',
    ].join('\n');

  const flowShadow = (autoLine: string) =>
    [
      'shared: &shared {',
      `  WUD_TRIGGER_DOCKER_L_AUTO:${autoLine}`,
      '  }',
      'aenv: &aenv',
      '  WUD_TRIGGER_DOCKER_L_PRUNE: 1',
      'b:',
      '  <<: [*aenv, *shared]',
      '',
    ].join('\n');

  const copied = (migrated: { content: string; preservedAutoNotes?: string[] }, copy: string) => {
    expect(
      migrated.content.endsWith(`  <<: [*aenv, *shared]\n  DD_ACTION_DOCKER_L_AUTO: ${copy}\n`),
    ).toBe(true);
    expect(migrated.preservedAutoNotes).toHaveLength(2);
  };

  test.each([
    [' false', 'false'],
    ['    false', 'false'],
    ["\t'false'", "'false'"],
    [' "false"', '"false"'],
    [' false   ', 'false'],
    [' false # note', 'false'],
  ])('copies %j from a block map', (autoLine, copy) => {
    const migrated = wud(shadow(autoLine));

    copied(migrated, copy);
    expect(migrated.preservedAutoNotes).toContain(NOTE_COPY);
  });

  test.each([
    [' false,', 'false'],
    [' false, ', 'false'],
    [' false,   # note', 'false'],
    [' false  ,  ', 'false'],
  ])('copies %j from a flow map', (autoLine, copy) => {
    copied(wud(flowShadow(autoLine)), copy);
  });

  test.each([
    [' !!bool false'],
    [' false;'],
    [' false extra'],
    [' &anchor false'],
    [' [false]'],
    [' "fa lse"'],
  ])('leaves %j alone because it is not one plain word', (autoLine) => {
    const migrated = wud(shadow(autoLine));

    expect(migrated.content).toBe(shadow(autoLine).replaceAll('WUD_TRIGGER_', 'DD_ACTION_'));
    expect(migrated.preservedAutoNotes).toEqual([]);
  });

  test('two triggers copied into the same environment keep the order they were found in', () => {
    const migrated = wud(
      [
        'shared: &shared',
        '  WUD_TRIGGER_DOCKER_L_AUTO: false',
        '  WUD_TRIGGER_DOCKER_M_AUTO: false',
        'aenv: &aenv',
        '  WUD_TRIGGER_DOCKER_L_PRUNE: 1',
        '  WUD_TRIGGER_DOCKER_M_PRUNE: 1',
        'b:',
        '  <<: [*aenv, *shared]',
        '',
      ].join('\n'),
    );

    expect(migrated.content).toBe(
      [
        'shared: &shared',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        '  DD_ACTION_DOCKER_M_AUTO: false',
        'aenv: &aenv',
        '  DD_ACTION_DOCKER_L_PRUNE: 1',
        '  DD_ACTION_DOCKER_L_AUTO: true',
        '  DD_ACTION_DOCKER_M_PRUNE: 1',
        '  DD_ACTION_DOCKER_M_AUTO: true',
        'b:',
        '  <<: [*aenv, *shared]',
        '  DD_ACTION_DOCKER_M_AUTO: false',
        '  DD_ACTION_DOCKER_L_AUTO: false',
        '',
      ].join('\n'),
    );
  });
});

describe('spacing in front of an added AUTO value', () => {
  test('a stray carriage return inside the spacing is kept as it was', () => {
    expect(wud('WUD_TRIGGER_DOCKER_A_X=\r x').content).toBe(
      'DD_ACTION_DOCKER_A_X=\r x\nDD_ACTION_DOCKER_A_AUTO=\r true',
    );
  });
});
