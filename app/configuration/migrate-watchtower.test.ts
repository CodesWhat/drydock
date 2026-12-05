import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import { migrateLegacyConfigContent, runConfigMigrateCommandIfRequested } from './migrate-cli.js';
import { migrateWatchtowerConfigContent } from './migrate-watchtower.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runCli(content: string, args: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-wt-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'compose.yaml');
  fs.writeFileSync(file, content, 'utf-8');
  const out: string[] = [];
  const err: string[] = [];
  const code = runConfigMigrateCommandIfRequested(
    ['config', 'migrate', '--file', 'compose.yaml', ...args],
    { cwd: dir, io: { out: (m) => out.push(m), err: (m) => err.push(m) } },
  );
  return { code, out, err, content: fs.readFileSync(file, 'utf-8') };
}

const FIXTURE = [
  'services:',
  '  watchtower:',
  '    image: containrrr/watchtower',
  '    environment:',
  '      - WATCHTOWER_POLL_INTERVAL=3600',
  '      - WATCHTOWER_CLEANUP=true',
  '  app:',
  '    image: nginx',
  '    labels:',
  '      - com.centurylinklabs.watchtower.enable=true',
  '      - com.centurylinklabs.watchtower.monitor-only=true',
  '      - com.centurylinklabs.watchtower.scope=prod',
  '      - com.centurylinklabs.watchtower.depends-on=/db,cache',
  '      - com.centurylinklabs.watchtower.no-pull=true',
  '      - com.centurylinklabs.watchtower.lifecycle.pre-update=/bin/backup',
  '      - com.centurylinklabs.watchtower.lifecycle.pre-update-timeout=30',
  '',
].join('\n');

describe('migrateWatchtowerConfigContent', () => {
  test('converts enable and depends-on, leaves the rest byte-for-byte, reports the rest', () => {
    const result = migrateWatchtowerConfigContent(FIXTURE);
    expect(result.content).toBe(
      FIXTURE.replace('com.centurylinklabs.watchtower.enable', 'dd.watch').replace(
        'com.centurylinklabs.watchtower.depends-on=/db,cache',
        'dd.depends_on=db,cache',
      ),
    );
    expect(result.labelReplacements).toBe(2);
    expect(result.convertedItems).toBe(2);
    expect(result.envReplacements).toBe(0);
    // 2 env + monitor-only, scope, no-pull, 2 lifecycle = 7 manual, +1 advisory depends-on
    expect(result.manualItems).toBe(7);
    expect(result.notes).toHaveLength(8);
    expect(result.notes[0]).toContain('WATCHTOWER_POLL_INTERVAL');
    expect(result.notes[1]).toContain('WATCHTOWER_CLEANUP');
    expect(result.notes[2]).toContain('monitor-only');
    expect(result.notes[2]).toContain('dd.action.exclude');
    expect(result.notes[3]).toContain('scope');
    expect(result.notes[4]).toContain('dd.depends_on.action=restart on that dependent');
    expect(result.notes[4]).toContain('bulk or dependency-group update');
    expect(result.notes[4]).not.toContain('on the dependency');
    expect(result.notes[5]).toContain('no-pull');
    expect(result.notes[6]).toContain('lifecycle.pre-update ');
    expect(result.notes[6]).toContain('/docs/configuration/hooks');
    expect(result.notes[7]).toContain('lifecycle.pre-update-timeout');
  });

  test('handles map, quoted, docker run and inline forms', () => {
    const input = [
      'labels:',
      '  com.centurylinklabs.watchtower.enable: "true"',
      "  com.centurylinklabs.watchtower.depends-on: '/db, /cache'",
      '  com.centurylinklabs.watchtower.depends-on: /web # note',
      'x: docker run --label com.centurylinklabs.watchtower.enable=true -l com.centurylinklabs.watchtower.depends-on=/db -p 80:80',
    ].join('\n');
    const result = migrateWatchtowerConfigContent(input);
    expect(result.content).toBe(
      [
        'labels:',
        '  dd.watch: "true"',
        "  dd.depends_on: 'db,cache'",
        '  dd.depends_on: web # note',
        'x: docker run --label dd.watch=true -l dd.depends_on=db -p 80:80',
      ].join('\n'),
    );
    expect(result.labelReplacements).toBe(5);
    expect(result.notes).toHaveLength(1);
  });

  test('preserves flow map separators and following labels', () => {
    const input = [
      'labels: {',
      '  com.centurylinklabs.watchtower.depends-on: /db, com.centurylinklabs.watchtower.enable: "true",',
      '  unrelated: true',
      '}',
    ].join('\n');
    expect(migrateWatchtowerConfigContent(input).content).toBe(
      'labels: {\n  dd.depends_on: db, dd.watch: "true",\n  unrelated: true\n}',
    );
  });

  test('preserves bare flow sequence delimiters and following labels', () => {
    const input =
      'labels: [com.centurylinklabs.watchtower.depends-on=/db, com.centurylinklabs.watchtower.enable=true]';
    expect(migrateWatchtowerConfigContent(input).content).toBe(
      'labels: [dd.depends_on=db, dd.watch=true]',
    );
  });

  test('keeps comma-separated dependencies in quoted flow sequence labels', () => {
    const input = 'labels: ["com.centurylinklabs.watchtower.depends-on=/db, /cache"]';
    expect(migrateWatchtowerConfigContent(input).content).toBe(
      'labels: ["dd.depends_on=db,cache"]',
    );
  });

  test('normalizes bare block lists and quoted flow map values', () => {
    const input = [
      'labels:',
      '  com.centurylinklabs.watchtower.depends-on: /db, /cache',
      'flow: {com.centurylinklabs.watchtower.depends-on: "/db, /cache"}',
    ].join('\n');
    expect(migrateWatchtowerConfigContent(input).content).toBe(
      'labels:\n  dd.depends_on: db,cache\nflow: {dd.depends_on: "db,cache"}',
    );
  });

  test('keeps collection values and escaped keys as written', () => {
    const collection = 'labels: [{com.centurylinklabs.watchtower.depends-on: [/db, /cache]}]';
    const escapedKey = 'labels: {"com.centurylinklabs.watchtower.depends-\\u006fn": /db}';
    const input = `${collection}\n---\n${escapedKey}`;
    expect(migrateWatchtowerConfigContent(input).content).toBe(
      `labels: [{dd.depends_on: [/db, /cache]}]\n---\n${escapedKey}`,
    );
  });

  test('renames a depends-on key that has no inline value and leaves the rest alone', () => {
    const input = [
      'labels:',
      '  - com.centurylinklabs.watchtower.depends-on=',
      '# see com.centurylinklabs.watchtower.depends-on in the old setup',
    ].join('\n');
    const result = migrateWatchtowerConfigContent(input);
    expect(result.content).toBe(
      ['labels:', '  - dd.depends_on=', '# see dd.depends_on in the old setup'].join('\n'),
    );
    expect(result.labelReplacements).toBe(2);
  });

  test('normalizes depends-on values when the key itself is quoted', () => {
    const input = [
      '  "com.centurylinklabs.watchtower.depends-on": "/db,/cache"',
      "  'com.centurylinklabs.watchtower.depends-on': '/db, /cache'",
      '  {"com.centurylinklabs.watchtower.depends-on":"/db"}',
      '  "com.centurylinklabs.watchtower.depends-on": "  /a , /b  "',
    ].join('\n');
    const result = migrateWatchtowerConfigContent(input);
    expect(result.content).toBe(
      [
        '  "dd.depends_on": "db,cache"',
        "  'dd.depends_on': 'db,cache'",
        '  {"dd.depends_on":"db"}',
        '  "dd.depends_on": "  a,b  "',
      ].join('\n'),
    );
  });

  test('deduplicates notes per distinct key and keeps input order', () => {
    const input = [
      'a: com.centurylinklabs.watchtower.scope',
      'b: WATCHTOWER_X=1',
      'c: com.centurylinklabs.watchtower.scope',
      'd: WATCHTOWER_X=2',
      'e: com.centurylinklabs.watchtower.stop-signal=SIGHUP',
    ].join('\n');
    const result = migrateWatchtowerConfigContent(input);
    expect(result.content).toBe(input);
    expect(result.notes).toHaveLength(3);
    expect(result.notes[0]).toContain('scope');
    expect(result.notes[1]).toContain('WATCHTOWER_X');
    expect(result.notes[2]).toContain('stop-signal');
  });

  test('reports an unknown watchtower label and similar near-miss keys', () => {
    const result = migrateWatchtowerConfigContent(
      '- com.centurylinklabs.watchtower.enabled=true\n',
    );
    expect(result.content).toBe('- com.centurylinklabs.watchtower.enabled=true\n');
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain('watchtower.enabled');
    expect(result.manualItems).toBe(1);
  });

  test('has no notes for a file without watchtower items', () => {
    const result = migrateWatchtowerConfigContent('services:\n  app:\n    image: nginx\n');
    expect(result.notes).toEqual([]);
    expect(result.manualItems).toBe(0);
  });

  test('does not match env names embedded in longer identifiers', () => {
    const result = migrateWatchtowerConfigContent('DD_WATCHTOWER_X=1\nMYWATCHTOWER_Y=2\n');
    expect(result.notes).toEqual([]);
  });
});

describe('migrateLegacyConfigContent watchtower notes', () => {
  test('auto source carries notes, trigger and wud sources do not', () => {
    expect(migrateLegacyConfigContent(FIXTURE, 'auto').notes).toHaveLength(8);
    expect(migrateLegacyConfigContent(FIXTURE, 'wud').notes).toBeUndefined();
    expect(migrateLegacyConfigContent(FIXTURE, 'trigger').notes).toBeUndefined();
  });
});

describe('config migrate CLI watchtower report', () => {
  test('applies conversions, prints notes and a report summary', () => {
    const result = runCli(FIXTURE, ['--source', 'watchtower']);
    expect(result.code).toBe(0);
    expect(result.content).toContain('dd.watch=true');
    expect(result.content).toContain('dd.depends_on=db,cache');
    expect(result.content).toContain('com.centurylinklabs.watchtower.scope=prod');
    const text = result.out.join('\n');
    expect(text).toContain('UPDATED');
    expect(text).toContain('(env=0, labels=2)');
    expect(text).toContain('NOTE');
    expect(text).toContain('WATCHTOWER_CLEANUP');
    expect(text).toContain('Watchtower report: converted=2, manual=7');
  });

  test('prints conversion counts when no notes are needed', () => {
    const result = runCli('labels: {com.centurylinklabs.watchtower.enable: "true"}\n', [
      '--source',
      'watchtower',
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Watchtower report: converted=1, manual=0');
  });

  test('dry-run prints the same report and writes nothing', () => {
    const applied = runCli(FIXTURE, ['--source', 'watchtower']);
    const dry = runCli(FIXTURE, ['--source', 'watchtower', '--dry-run']);
    expect(dry.content).toBe(FIXTURE);
    expect(
      dry.out.filter((l) => l.includes('NOTE')).map((l) => l.replace(/^.*NOTE \S+: /, '')),
    ).toEqual(
      applied.out.filter((l) => l.includes('NOTE')).map((l) => l.replace(/^.*NOTE \S+: /, '')),
    );
    expect(dry.out.join('\n')).toContain('DRY-RUN');
  });

  test('running twice makes no further rewrites and repeats the manual notes', () => {
    const first = runCli(FIXTURE, ['--source', 'watchtower']);
    const second = runCli(first.content, ['--source', 'watchtower']);
    expect(second.content).toBe(first.content);
    const text = second.out.join('\n');
    expect(text).toContain('UNCHANGED');
    expect(text).toContain('scope');
  });

  test('prints no notes for a file with none of these', () => {
    const result = runCli('services:\n  app:\n    labels:\n      - dd.watch=true\n');
    expect(result.out.join('\n')).not.toContain('NOTE');
    expect(result.out.join('\n')).not.toContain('Watchtower report');
  });

  test('wud and trigger sources never print watchtower notes', () => {
    for (const source of ['wud', 'trigger']) {
      const result = runCli(FIXTURE, ['--source', source]);
      expect(result.out.join('\n')).not.toContain('NOTE');
    }
  });
});
