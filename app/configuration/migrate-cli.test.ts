import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { parseDocument } from 'yaml';

import { getTriggerCategoryForType } from '../triggers/trigger-category.js';

import { migrateLegacyConfigContent, runConfigMigrateCommandIfRequested } from './migrate-cli.js';

function createIoCollector() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (message: string) => out.push(message),
      err: (message: string) => err.push(message),
    },
    out,
    err,
  };
}

const tempDirsToCleanup: string[] = [];

function withTempDir(run: (tempDir: string) => void) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-migrate-'));
  tempDirsToCleanup.push(tempDir);
  run(tempDir);
}

afterAll(() => {
  for (const tempDir of tempDirsToCleanup) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('migrateLegacyConfigContent', () => {
  test('migrates known WUD env vars and labels to drydock prefixes', () => {
    const content = `
WUD_SERVER_PORT=3000
export WUD_SERVER_HOST=0.0.0.0
  - WUD_WATCHER_LOCAL_PORT=2375
WUD_WATCHER_LOCAL_HOST: socket-proxy
labels:
  - wud.watch=true
  - "wud.tag.include=^v"
  wud.display.name: my-app
  wud.compose.file: /opt/wud-compose.yml
`;

    const migrated = migrateLegacyConfigContent(content);

    expect(migrated.content).toContain('DD_SERVER_PORT=3000');
    expect(migrated.content).toContain('export DD_SERVER_HOST=0.0.0.0');
    expect(migrated.content).toContain('- DD_WATCHER_LOCAL_PORT=2375');
    expect(migrated.content).toContain('DD_WATCHER_LOCAL_HOST: socket-proxy');
    expect(migrated.content).toContain('dd.watch=true');
    expect(migrated.content).toContain('"dd.tag.include=^v"');
    expect(migrated.content).toContain('dd.display.name: my-app');
    expect(migrated.content).toContain('dd.compose.file: /opt/wud-compose.yml');
    expect(migrated.envReplacements).toBe(4);
    expect(migrated.labelReplacements).toBe(4);
  });

  test('migrates wud.webhook.enabled and wud.display.picture labels to drydock prefixes', () => {
    const content = `
labels:
  wud.webhook.enabled: "false"
  wud.display.picture: https://example.com/pic.png
`;

    const migrated = migrateLegacyConfigContent(content);

    expect(migrated.content).toContain('dd.webhook.enabled: "false"');
    expect(migrated.content).toContain('dd.display.picture: https://example.com/pic.png');
    expect(migrated.labelReplacements).toBe(2);
  });

  test('migrates watchtower labels when source is watchtower', () => {
    const content = `
services:
  app:
    labels:
      - com.centurylinklabs.watchtower.enable=true
      com.centurylinklabs.watchtower.enable: "false"
`;

    const migrated = migrateLegacyConfigContent(content, 'watchtower');

    expect(migrated.content).toContain('- dd.watch=true');
    expect(migrated.content).toContain('dd.watch: "false"');
    expect(migrated.envReplacements).toBe(0);
    expect(migrated.labelReplacements).toBe(2);
  });

  test('wud source maps the OIDC id token algorithm variable', () => {
    const migrated = migrateLegacyConfigContent(
      'WUD_AUTH_OIDC_SSO_IDTOKENSIGNEDALG=ES256\n',
      'wud',
    );

    expect(migrated.content).toBe('DD_AUTH_OIDC_SSO_IDTOKENSIGNEDALG=ES256\n');
    expect(migrated.envReplacements).toBe(1);
  });

  test('auto source migrates both wud and watchtower patterns', () => {
    const content = `
WUD_SERVER_PORT=3000
labels:
  - wud.watch=true
  - com.centurylinklabs.watchtower.enable=false
`;

    const migrated = migrateLegacyConfigContent(content, 'auto');

    expect(migrated.content).toContain('DD_SERVER_PORT=3000');
    expect(migrated.content).toContain('dd.watch=true');
    expect(migrated.content).toContain('dd.watch=false');
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.labelReplacements).toBe(2);
  });

  test('wud source migrates only WUD patterns', () => {
    const content = `
WUD_SERVER_PORT=3000
labels:
  - wud.watch=true
  - com.centurylinklabs.watchtower.enable=false
`;

    const migrated = migrateLegacyConfigContent(content, 'wud');

    expect(migrated.content).toContain('DD_SERVER_PORT=3000');
    expect(migrated.content).toContain('dd.watch=true');
    expect(migrated.content).toContain('com.centurylinklabs.watchtower.enable=false');
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.labelReplacements).toBe(1);
  });

  test('migrates legacy trigger env vars and labels by provider category', () => {
    const content = `
DD_TRIGGER_DOCKER_UPDATE_ENABLED=true
export DD_TRIGGER_SLACK_NOTIFY_URL=https://hooks.example.com
  - DD_TRIGGER_COMMAND_HOOK_ENABLED=false
DD_TRIGGER_TEAMS_ALERT_ENABLED: "true"
labels:
  - dd.trigger.include=docker.update:major,slack.notify:minor
  dd.trigger.exclude: "smtp.alert"
`;

    const migrated = migrateLegacyConfigContent(content, 'trigger');

    expect(migrated.content).toContain('DD_ACTION_DOCKER_UPDATE_ENABLED=true');
    expect(migrated.content).toContain(
      'export DD_NOTIFICATION_SLACK_NOTIFY_URL=https://hooks.example.com',
    );
    expect(migrated.content).toContain('- DD_ACTION_COMMAND_HOOK_ENABLED=false');
    expect(migrated.content).toContain('DD_NOTIFICATION_TEAMS_ALERT_ENABLED: "true"');
    expect(migrated.content).toContain('- dd.action.include=docker.update:major');
    expect(migrated.content).toContain('- dd.notification.include=slack.notify:minor');
    expect(migrated.content).toContain('dd.notification.exclude: "smtp.alert"');
    expect(migrated.content).not.toContain('dd.action.exclude');
    expect(migrated.envReplacements).toBe(4);
    expect(migrated.labelReplacements).toBe(2);
  });

  test('auto source chains WUD trigger labels into category-scoped labels', () => {
    const content = `
labels:
  - wud.trigger.include=slack.notify:major
  - wud.trigger.exclude=smtp.alert
`;

    const migrated = migrateLegacyConfigContent(content, 'auto');

    expect(migrated.content).toContain('- dd.notification.include=slack.notify:major');
    expect(migrated.content).toContain('- dd.notification.exclude=smtp.alert');
    expect(migrated.content).not.toContain('dd.action.');
    expect(migrated.envReplacements).toBe(0);
    expect(migrated.labelReplacements).toBe(2);
  });

  test('avoids partial label matches', () => {
    const content = `
labels:
  - wud.watch=false
  - wud.watcher=true
  - com.centurylinklabs.watchtower.enable=true
  - com.centurylinklabs.watchtower.enabled=true
  - prefixwud.watch=true
`;

    const migrated = migrateLegacyConfigContent(content, 'auto');

    expect(migrated.content).toContain('- dd.watch=false');
    expect(migrated.content).toContain('- dd.watch=true');
    expect(migrated.content).toContain('- wud.watcher=true');
    expect(migrated.content).toContain('- com.centurylinklabs.watchtower.enabled=true');
    expect(migrated.content).toContain('- prefixwud.watch=true');
    expect(migrated.labelReplacements).toBe(2);
  });

  test('does not construct label regex patterns during migration passes', () => {
    const content = `
labels:
  - wud.watch=true
  - com.centurylinklabs.watchtower.enable=false
`;
    const originalRegExp = globalThis.RegExp;
    let constructorCalls = 0;
    const countingRegExp = function (this: RegExp, pattern?: string | RegExp, flags?: string) {
      constructorCalls += 1;
      return new originalRegExp(pattern, flags);
    } as unknown as RegExpConstructor;
    Object.setPrototypeOf(countingRegExp, originalRegExp);
    countingRegExp.prototype = originalRegExp.prototype;
    (globalThis as { RegExp: RegExpConstructor }).RegExp = countingRegExp;

    try {
      migrateLegacyConfigContent(content, 'auto');
    } finally {
      (globalThis as { RegExp: RegExpConstructor }).RegExp = originalRegExp;
    }

    expect(constructorCalls).toBe(0);
  });

  // --- Regex anchor / prefix / separator precision tests ---

  test('WUD env replacement: requires ^ anchor (does not replace mid-line WUD_ occurrences)', () => {
    // A mid-line occurrence should NOT be replaced by env patterns
    // The mutant removes the ^ anchor, which would cause mid-line replacements
    const content = `# WUD_SERVER_PORT appears in comment: WUD_SERVER_PORT=3000\nWUD_SERVER_PORT=3000\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    // line-start occurrence is replaced
    expect(migrated.content).toContain('DD_SERVER_PORT=3000');
    // The comment line must remain intact — only 1 replacement total
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: export pattern requires space+ after export (not just space)', () => {
    // Mutant: /^(\s*export\s)WUD_/ (single space, no +) would fail to match "export  WUD_" (two spaces)
    const content = `export  WUD_SERVER_PORT=3000\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('export  DD_SERVER_PORT=3000');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: export pattern prefix captures leading whitespace', () => {
    // Mutant: /^(\S*export\s+)/ would fail on "  export WUD_" (whitespace before export)
    const content = `  export WUD_SERVER_PORT=3000\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('  export DD_SERVER_PORT=3000');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: list-item requires space* before dash (not S*)', () => {
    // Mutant /^(\s*-\s['"]?)/ (single space after dash) would fail to match "  -  WUD_" (multiple spaces)
    const content = `  -  WUD_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    // Should be replaced (multiple spaces after dash is still valid list item format)
    // or if not replaced by the dash-pattern, captured by plain whitespace pattern
    expect(migrated.envReplacements).toBeGreaterThanOrEqual(1);
  });

  test('WUD env replacement: list-item closing quote is optional (captures quoted suffix)', () => {
    // Mutant [^'"]? in suffix would prevent matching when actual quotes are present
    // Test: "  - WUD_FOO=bar" (no quotes) and "  - 'WUD_FOO=bar'" (single-quoted)
    const content = `  - 'WUD_FOO=bar'\n  - WUD_BAZ=qux\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain("- 'DD_FOO=bar'");
    expect(migrated.content).toContain('- DD_BAZ=qux');
    expect(migrated.envReplacements).toBe(2);
  });

  test('WUD env replacement: list-item separator is space+= not space*= (suffix precision)', () => {
    // Mutant ['"]?\S*= would match 'WUD_FOO =bar' but also 'WUD_FOO xyz=bar' (not valid)
    // Check that a trailing-quoted value with = works: "WUD_FOO"=bar
    const content = `"WUD_FOO"=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('"DD_FOO"=bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD colon-pattern: requires ^ anchor', () => {
    // Mutant removes ^ from /^(\s*['"]?)WUD_([A-Z0-9_]+)(['"]?\s*:)/gm
    // With content that has WUD_FOO: only at start of line (not mid-line)
    const content = `WUD_FOO: bar\n# prefix WUD_FOO: not start of line\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    // exactly 1 replacement (the line-start one)
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.content).toContain('DD_FOO: bar');
  });

  test('WUD colon-pattern: quoted key with space before colon is handled', () => {
    // Mutant ['"]?\S*: would match 'WUD_FOO  :' but also patterns without proper spacing
    // Test with quoted key and proper colon
    const content = `"WUD_FOO": bar\n'WUD_BAZ'  : qux\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('"DD_FOO": bar');
    expect(migrated.envReplacements).toBe(2);
  });

  test('WUD env replacement: handles leading whitespace (list-item style without quotes)', () => {
    const content = `  WUD_SERVER_PORT=9000\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('  DD_SERVER_PORT=9000');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: handles quoted list-item style', () => {
    // - "WUD_FOO=bar" style (with quotes before var name)
    const content = `  - "WUD_FOO=bar"\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('- "DD_FOO=bar"');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: handles single-quoted list-item style', () => {
    const content = `  - 'WUD_FOO=bar'\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain("- 'DD_FOO=bar'");
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: handles quoted YAML map style with colon separator', () => {
    // "WUD_FOO": value — quoted key with colon
    const content = `  "WUD_FOO": bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('"DD_FOO": bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: does not replace colon-separator form with equals', () => {
    // The YAML colon pattern should NOT fire for "=" terminated vars
    const content = `WUD_FOO=bar\nWUD_BAZ: qux\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.envReplacements).toBe(2);
    expect(migrated.content).toContain('DD_FOO=bar');
    expect(migrated.content).toContain('DD_BAZ: qux');
  });

  test('WUD env replacement: export with spaces before = is replaced', () => {
    const content = `export WUD_SERVER_PORT =3000\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('export DD_SERVER_PORT =3000');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: export without space between WUD_ and = should still match', () => {
    const content = `export WUD_FOO=1\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('export DD_FOO=1');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD env replacement: list-item without space after dash falls through to plain pattern', () => {
    // "  -WUD_FOO=bar" (hyphen directly before WUD) — should NOT match the dash+space pattern
    // but will match the plain `\s*['"]?WUD_` pattern
    const content = `  -WUD_FOO=bar\n  - WUD_BAR=baz\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.envReplacements).toBeGreaterThanOrEqual(1);
  });

  test('WUD export env: does NOT replace mid-line export WUD_ (anchor required)', () => {
    // Kills 133:5 anchor mutant: /(\s*export\s+)WUD_/ vs /^(\s*export\s+)WUD_/
    // Without ^, "text  export WUD_" would be replaced; with ^, only line-start export is replaced
    const content = `inlinetext  export WUD_FOO=bar\nexport WUD_BAR=baz\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    // Only the line-start "export WUD_BAR" should be replaced
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.content).toContain('export DD_BAR=baz');
    // The mid-line one should remain unchanged
    expect(migrated.content).toContain('inlinetext  export WUD_FOO=bar');
  });

  test('WUD list-item env: does NOT replace mid-line - WUD_ (anchor required)', () => {
    // Kills 134:5 anchor mutant: /(\s*-\s*['"]?)WUD_/ vs /^(\s*-\s*['"]?)WUD_/
    // Without ^, "text - WUD_FOO=bar" mid-line would be replaced; with ^ only line-start
    const content = `text - WUD_FOO=bar\n  - WUD_BAR=baz\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    // Only the line-start "  - WUD_BAR=baz" should be replaced
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.content).toContain('- DD_BAR=baz');
    expect(migrated.content).toContain('text - WUD_FOO=bar');
  });

  test('WUD list-item env: matches quoted trailing separator (space before =)', () => {
    // Kills 134:5 ['"]?\S*= mutant — \S*= won't match a space before =
    // Test: "  - WUD_FOO =" (space before =) — pattern ['"]?\s*= should match
    const content = `  - WUD_FOO =bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('- DD_FOO =bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD plain env: matches space before = separator', () => {
    // Kills 135:5 ['"]?\S*= mutant — \S*= won't match a space before =
    const content = `WUD_FOO =bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('DD_FOO =bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('WUD list-item env: [^\'"]? suffix mutant — trailing quote before = should be preserved', () => {
    // Kills 134:5 [^'"]?\s*= mutant — [^'"]? cannot match a quote char
    // Test: suffix has a closing quote before = like: "WUD_FOO"=
    // In `  - "WUD_FOO"=bar`, group 3 is `"=` which matches ['"]?\s*= but NOT [^'"]?\s*=
    const content = `  - "WUD_FOO"=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toContain('- "DD_FOO"=bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger env replacement: requires ^ anchor (does not replace mid-line)', () => {
    // Mutant removes the ^ anchor, so mid-line occurrences would also be replaced
    const content = `# DD_TRIGGER_DOCKER_FOO=bar mid-line\nDD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('DD_ACTION_DOCKER_FOO=bar');
    // exactly 1 replacement (line-start only)
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger export pattern: requires space+ after export (not single space)', () => {
    // Mutant /^(\s*export\s)DD_TRIGGER_/ would fail on "export  DD_TRIGGER_" (two spaces)
    const content = `export  DD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('export  DD_ACTION_DOCKER_FOO=bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger export pattern: requires = not S*= for separator', () => {
    // Mutant /^(\s*export\s+)DD_TRIGGER_([A-Z0-9_]+)(\S*=)/ — \S*= would match " foo=bar"
    // ensure the replacement preserves the trailing space before =
    const content = `export DD_TRIGGER_DOCKER_FOO =bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('export DD_ACTION_DOCKER_FOO =bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger export pattern: captures leading whitespace', () => {
    // Mutant /^(\S*export\s+)/ would fail on "  export DD_TRIGGER_" (leading spaces)
    const content = `  export DD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('  export DD_ACTION_DOCKER_FOO=bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger list-item: closing quote is optional (captures quoted suffix)', () => {
    // Mutant [^'"]?\s*= in suffix prevents matching when actual trailing quote present
    const content = `  - 'DD_TRIGGER_DOCKER_FOO=bar'\n  - DD_TRIGGER_DOCKER_BAZ=qux\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain("- 'DD_ACTION_DOCKER_FOO=bar'");
    expect(migrated.content).toContain('- DD_ACTION_DOCKER_BAZ=qux');
    expect(migrated.envReplacements).toBe(2);
  });

  test('trigger list-item: closing separator is space*= not S*=', () => {
    // Mutant ['"]?\S*= would match things without space before =
    const content = `"DD_TRIGGER_DOCKER_FOO"=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('"DD_ACTION_DOCKER_FOO"=bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger list-item: requires space* after dash (not single space only)', () => {
    // Mutant /^(\s*-\s['"]?)/ (single \s after dash) misses multiple spaces
    const content = `  -  DD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    // captured by some pattern
    expect(migrated.envReplacements).toBeGreaterThanOrEqual(1);
  });

  test('trigger export: does NOT replace mid-line export DD_TRIGGER_ (anchor required)', () => {
    // Kills 181:5 anchor mutant: /(\s*export\s+)DD_TRIGGER_/ vs /^(\s*export\s+)DD_TRIGGER_/
    const content = `inlinetext  export DD_TRIGGER_DOCKER_FOO=bar\nexport DD_TRIGGER_DOCKER_BAR=baz\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.content).toContain('export DD_ACTION_DOCKER_BAR=baz');
    expect(migrated.content).toContain('inlinetext  export DD_TRIGGER_DOCKER_FOO=bar');
  });

  test('trigger list-item: does NOT replace mid-line - DD_TRIGGER_ (anchor required)', () => {
    // Kills 182:5 anchor mutant
    const content = `text - DD_TRIGGER_DOCKER_FOO=bar\n  - DD_TRIGGER_DOCKER_BAR=baz\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.content).toContain('- DD_ACTION_DOCKER_BAR=baz');
    expect(migrated.content).toContain('text - DD_TRIGGER_DOCKER_FOO=bar');
  });

  test('trigger list-item: matches space before = (kills S*= mutant)', () => {
    // Kills 182:5 ['"]?\S*= mutant
    const content = `  - DD_TRIGGER_DOCKER_FOO =bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('- DD_ACTION_DOCKER_FOO =bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger list-item: trailing quote before = is preserved', () => {
    // Kills 182:5 [^\'"]?\s*= mutant
    const content = `  - "DD_TRIGGER_DOCKER_FOO"=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('- "DD_ACTION_DOCKER_FOO"=bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger plain env: matches space before = (kills S*= mutant)', () => {
    // Kills 183:5 ['"]?\S*= mutant
    const content = `DD_TRIGGER_DOCKER_FOO =bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('DD_ACTION_DOCKER_FOO =bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger colon-pattern: matches space before : (kills S*: mutant)', () => {
    // Kills 197:5 ['"]?\S*: mutant — \S*: won't match space before :
    const content = `DD_TRIGGER_DOCKER_FOO : bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('DD_ACTION_DOCKER_FOO : bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger colon-pattern: requires ^ anchor', () => {
    // Mutant removes ^ from /^(\s*['"]?)DD_TRIGGER_([A-Z0-9_]+)(['"]?\s*:)/gm
    const content = `DD_TRIGGER_DOCKER_FOO: bar\n# prefix DD_TRIGGER_DOCKER_FOO: not start\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.content).toContain('DD_ACTION_DOCKER_FOO: bar');
  });

  test('trigger plain pattern: prefix is s* not S*', () => {
    // Mutant /^(\S*['"]?)DD_TRIGGER_/ — \S* would NOT match leading whitespace
    // "  DD_TRIGGER_DOCKER_FOO=bar" should match
    const content = `  DD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('  DD_ACTION_DOCKER_FOO=bar');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger env replacement: handles export style', () => {
    const content = `export DD_TRIGGER_SLACK_TOKEN=abc\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('export DD_NOTIFICATION_SLACK_TOKEN=abc');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger env replacement: handles quoted list-item style', () => {
    const content = `  - "DD_TRIGGER_DOCKER_FOO=bar"\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('- "DD_ACTION_DOCKER_FOO=bar"');
    expect(migrated.envReplacements).toBe(1);
  });

  test('trigger env replacement: handles YAML map style with colon separator', () => {
    const content = `  DD_TRIGGER_DOCKER_FOO: bar\n  "DD_TRIGGER_DOCKER_BAZ": qux\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain('DD_ACTION_DOCKER_FOO: bar');
    expect(migrated.content).toContain('"DD_ACTION_DOCKER_BAZ": qux');
    expect(migrated.envReplacements).toBe(2);
  });

  test('trigger env replacement: handles single-quoted list-item style', () => {
    const content = `  - 'DD_TRIGGER_DOCKER_FOO=bar'\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toContain("- 'DD_ACTION_DOCKER_FOO=bar'");
    expect(migrated.envReplacements).toBe(1);
  });

  test('auto mode sums WUD + trigger envReplacements correctly', () => {
    // Both WUD env vars and DD_TRIGGER env vars in same content
    const content = `WUD_SERVER_PORT=3000\nDD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'auto');
    expect(migrated.content).toContain('DD_SERVER_PORT=3000');
    expect(migrated.content).toContain('DD_ACTION_DOCKER_FOO=bar');
    // envReplacements must be sum of both passes (1 + 0 + 1 = 2, watchtower adds 0)
    expect(migrated.envReplacements).toBe(2);
  });

  test('auto mode sums WUD + watchtower + trigger envReplacements and labelReplacements', () => {
    const content = [
      'WUD_SERVER_PORT=3000',
      'DD_TRIGGER_DOCKER_FOO=bar',
      'labels:',
      '  - wud.watch=true',
      '  - com.centurylinklabs.watchtower.enable=true',
    ].join('\n');
    const migrated = migrateLegacyConfigContent(content, 'auto');
    // WUD env: 1, watchtower env: 0, trigger env: 1 → total 2
    expect(migrated.envReplacements).toBe(2);
    // WUD labels: 1 (wud.watch), watchtower labels: 1, trigger labels: 0 → total 2
    expect(migrated.labelReplacements).toBe(2);
  });

  test('migrateLegacyConfigContent default source is auto (same as explicit auto)', () => {
    const content = `WUD_SERVER_PORT=3000\nDD_TRIGGER_DOCKER_FOO=bar\n`;
    const implicit = migrateLegacyConfigContent(content);
    const explicit = migrateLegacyConfigContent(content, 'auto');
    expect(implicit.content).toBe(explicit.content);
    expect(implicit.envReplacements).toBe(explicit.envReplacements);
    expect(implicit.labelReplacements).toBe(explicit.labelReplacements);
  });

  test('wud source does not migrate DD_TRIGGER_ vars', () => {
    const content = `DD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'wud');
    expect(migrated.content).toBe(content);
    expect(migrated.envReplacements).toBe(0);
  });

  test('watchtower source does not migrate WUD_ or DD_TRIGGER_ env vars', () => {
    const content = `WUD_SERVER_PORT=3000\nDD_TRIGGER_DOCKER_FOO=bar\n`;
    const migrated = migrateLegacyConfigContent(content, 'watchtower');
    expect(migrated.content).toBe(content);
    expect(migrated.envReplacements).toBe(0);
  });

  test('trigger source does not migrate WUD_ env vars', () => {
    const content = `WUD_SERVER_PORT=3000\n`;
    const migrated = migrateLegacyConfigContent(content, 'trigger');
    expect(migrated.content).toBe(content);
    expect(migrated.envReplacements).toBe(0);
  });
});

describe('WUD 9.x migration contract', () => {
  const wud = (content: string) => migrateLegacyConfigContent(content, 'wud');

  test.each([
    ['export WUD_TRIGGER_DOCKER_UP_AUTO=1\n', 'export DD_ACTION_DOCKER_UP_AUTO=1\n'],
    ['  - WUD_TRIGGER_DOCKER_UP_AUTO=1\n', '  - DD_ACTION_DOCKER_UP_AUTO=1\n'],
    ['  - "WUD_TRIGGER_DOCKER_UP_AUTO=1"\n', '  - "DD_ACTION_DOCKER_UP_AUTO=1"\n'],
    ['WUD_TRIGGER_DOCKER_UP_AUTO=1\n', 'DD_ACTION_DOCKER_UP_AUTO=1\n'],
    ['  "WUD_TRIGGER_DOCKER_UP_AUTO": "1"\n', '  "DD_ACTION_DOCKER_UP_AUTO": "1"\n'],
    ['  WUD_TRIGGER_DOCKER_UP_AUTO: 1\n', '  DD_ACTION_DOCKER_UP_AUTO: 1\n'],
    ['export WUD_TRIGGER_SLACK_N_URL=u\n', 'export DD_NOTIFICATION_SLACK_N_URL=u\n'],
    ['  - WUD_TRIGGER_SLACK_N_URL=u\n', '  - DD_NOTIFICATION_SLACK_N_URL=u\n'],
    ["  - 'WUD_TRIGGER_SLACK_N_URL=u'\n", "  - 'DD_NOTIFICATION_SLACK_N_URL=u'\n"],
    ['WUD_TRIGGER_SLACK_N_URL=u\n', 'DD_NOTIFICATION_SLACK_N_URL=u\n'],
    ['  WUD_TRIGGER_SLACK_N_URL: u\n', '  DD_NOTIFICATION_SLACK_N_URL: u\n'],
  ])('wud trigger env line %j', (input, expected) => {
    const migrated = wud(input);
    expect(migrated.content).toBe(expected);
    expect(migrated.envReplacements).toBe(1);
  });

  test('applies the WUD trigger type renames before classifying', () => {
    const migrated = wud('WUD_TRIGGER_GITHUBACTIONS_CI_TOKEN=a\nWUD_TRIGGER_GITLABCI_CI_URL=b\n');
    expect(migrated.content).toBe(
      'DD_NOTIFICATION_GITHUBDISPATCH_CI_TOKEN=a\nDD_NOTIFICATION_GITLABPIPELINE_CI_URL=b\n',
    );
    expect(migrated.envReplacements).toBe(2);
  });

  test('applies the same renames and split in the trigger pass', () => {
    const migrated = migrateLegacyConfigContent(
      'DD_TRIGGER_GITHUBACTIONS_CI_X=a\nDD_TRIGGER_SLACK_NOTIFY_URL=u\nDD_TRIGGER_COMMAND_RUN_CMD=c\n',
      'trigger',
    );
    expect(migrated.content).toBe(
      'DD_NOTIFICATION_GITHUBDISPATCH_CI_X=a\nDD_NOTIFICATION_SLACK_NOTIFY_URL=u\nDD_ACTION_COMMAND_RUN_CMD=c\n',
    );
    expect(migrated.envReplacements).toBe(3);
  });

  test('a trigger line with a single segment follows the startup rejection mapping', () => {
    const migrated = migrateLegacyConfigContent(
      'DD_TRIGGER_FOO=1\nDD_TRIGGER_DOCKER=1\n',
      'trigger',
    );
    expect(migrated.content).toBe('DD_NOTIFICATION_FOO=1\nDD_ACTION_DOCKER=1\n');
  });

  test('renames the four WUD OIDC options, including __FILE variants', () => {
    const migrated = wud(
      [
        'WUD_AUTH_OIDC_SSO_RWGROUP=a',
        'WUD_AUTH_OIDC_SSO_ROGROUP=b',
        'WUD_AUTH_OIDC_SSO_GROUPSCLAIM=c',
        'WUD_AUTH_OIDC_SSO_IDTOKENSIGNEDRESPONSEALG=d',
        'WUD_AUTH_OIDC_SSO_RWGROUP__FILE=/run/secrets/a',
        '',
      ].join('\n'),
    );
    expect(migrated.content).toBe(
      [
        'DD_AUTH_OIDC_SSO_OPERATORGROUP=a',
        'DD_AUTH_OIDC_SSO_VIEWERGROUP=b',
        'DD_AUTH_OIDC_SSO_GROUPCLAIM=c',
        'DD_AUTH_OIDC_SSO_IDTOKENSIGNEDALG=d',
        'DD_AUTH_OIDC_SSO_OPERATORGROUP__FILE=/run/secrets/a',
        '',
      ].join('\n'),
    );
    expect(migrated.envReplacements).toBe(5);
  });

  test('OIDC renames match only the final segment, so a provider named like a key is untouched', () => {
    const migrated = wud(
      'WUD_AUTH_OIDC_ROGROUP_CLIENTID=x\nWUD_AUTH_OIDC_ROGROUP_ROGROUP=y\nWUD_AUTH_OIDC_RWGROUP=z\n',
    );
    expect(migrated.content).toBe(
      'DD_AUTH_OIDC_ROGROUP_CLIENTID=x\nDD_AUTH_OIDC_ROGROUP_VIEWERGROUP=y\nDD_AUTH_OIDC_RWGROUP=z\n',
    );
  });

  test('names with no Drydock target keep the plain prefix swap', () => {
    const migrated = wud('WUD_AUTH_ADMIN_USER=a\nWUD_WATCHER_LOCAL_PATHMAPPING_X=b\n');
    expect(migrated.content).toBe('DD_AUTH_ADMIN_USER=a\nDD_WATCHER_LOCAL_PATHMAPPING_X=b\n');
  });

  test.each(['trigger', 'wud', 'auto'] as const)(
    'reports a scoped label collision and preserves the input file in %s mode',
    (source) => {
      withTempDir((cwd) => {
        const legacy = source === 'trigger' ? 'dd' : 'wud';
        const file = path.join(cwd, 'compose.yaml');
        const input = [
          'labels:',
          `  ${legacy}.trigger.include: docker.local,slack.ops`,
          '  "dd.notification.include": smtp.mail',
        ].join('\n');
        fs.writeFileSync(file, input);
        const { io, err } = createIoCollector();
        const result = runConfigMigrateCommandIfRequested(
          ['config', 'migrate', '--source', source, '--file', 'compose.yaml'],
          { cwd, io },
        );
        expect(result).toBe(1);
        expect(err.join('\n')).toContain('dd.notification.include');
        expect(fs.readFileSync(file, 'utf8')).toBe(input);
      });
    },
  );

  test.each(['"dd.notification.include=smtp.mail"', '*notify'])(
    'reports duplicate destinations in a Compose labels list before writing (%s)',
    (existing) => {
      withTempDir((cwd) => {
        const file = path.join(cwd, 'compose.yaml');
        const input = [
          'x-notify: &notify dd.notification.include=smtp.mail',
          'labels:',
          '  - dd.trigger.include=docker.local,slack.ops',
          `  - ${existing}`,
        ].join('\n');
        fs.writeFileSync(file, input);
        const { io, err } = createIoCollector();
        expect(runConfigMigrateCommandIfRequested(['config', 'migrate'], { cwd, io })).toBe(1);
        expect(err.join('\n')).toContain('dd.notification.include');
        expect(fs.readFileSync(file, 'utf8')).toBe(input);
      });
    },
  );

  test('checks each labels list independently and ignores other Compose lists', () => {
    const input = [
      'x-label: &maintainer com.example.maintainer=ops',
      'services:',
      '  first:',
      '    labels: ["dd.notification.include=smtp.mail"]',
      '  second:',
      '    labels:',
      '      - *maintainer',
      '      - 123',
      '      - dd.trigger.include=slack.ops',
      '    command: ["dd.notification.include=a", "dd.notification.include=b"]',
    ].join('\n');
    expect(migrateLegacyConfigContent(input).content).toBe(
      input.replace('dd.trigger.include', 'dd.notification.include'),
    );
  });

  test('allows the same scoped label in different mappings', () => {
    const input = [
      'services:',
      '  first:',
      '    labels:',
      '      dd.notification.include: smtp.mail',
      '  second:',
      '    labels:',
      '      dd.trigger.include: slack.ops',
    ].join('\n');
    expect(migrateLegacyConfigContent(input, 'trigger').content).toBe(
      input.replace('dd.trigger.include', 'dd.notification.include'),
    );
  });

  test('splits a mixed include value into two label lines keeping indent, marker and quoting', () => {
    const migrated = wud(
      '    labels:\n      - wud.trigger.include=docker.update:major,slack.notify:minor,gitlabci.build\n',
    );
    expect(migrated.content).toBe(
      '    labels:\n      - dd.action.include=docker.update:major\n      - dd.notification.include=slack.notify:minor,gitlabpipeline.build\n',
    );
    expect(migrated.labelReplacements).toBe(1);
  });

  test.each([
    [
      '  - "wud.trigger.include=docker.up,slack.n"\n',
      '  - "dd.action.include=docker.up"\n  - "dd.notification.include=slack.n"\n',
    ],
    [
      '  wud.trigger.exclude: "docker.up, slack.n:minor"\n',
      '  dd.action.exclude: "docker.up"\n  dd.notification.exclude: "slack.n:minor"\n',
    ],
    [
      '  "wud.trigger.include": docker.up,smtp.n\n',
      '  "dd.action.include": docker.up\n  "dd.notification.include": smtp.n\n',
    ],
    [
      'docker run --label wud.trigger.include=docker.up,slack.n img\n',
      'docker run --label dd.action.include=docker.up --label dd.notification.include=slack.n img\n',
    ],
    [
      'docker run -l "wud.trigger.include=docker.up,slack.n" img\n',
      'docker run -l "dd.action.include=docker.up" -l "dd.notification.include=slack.n" img\n',
    ],
  ])('splits label line %j', (input, expected) => {
    const migrated = wud(input);
    expect(migrated.content).toBe(expected);
    expect(migrated.labelReplacements).toBe(1);
  });

  test.each([
    ['wud', 'wud'],
    ['auto', 'wud'],
  ])('migrates every trigger label on one line (%s)', (_name, tag) => {
    const run = tag === 'wud' ? wud : (c: string) => migrateLegacyConfigContent(c, 'auto');
    const input =
      'docker run --label wud.trigger.include=slack.n --label wud.trigger.exclude=docker.up img\n' +
      '  labels: {wud.trigger.include: "slack.n", wud.trigger.exclude: "docker.up"}\n';
    const migrated = run(input);
    expect(migrated.content).not.toMatch(/\.trigger\.(include|exclude)/);
    expect(migrated.content).toContain(
      'docker run --label dd.notification.include=slack.n --label dd.action.exclude=docker.up img',
    );
    expect(migrated.labelReplacements).toBe(4);
    expect(run(migrated.content).content).toBe(migrated.content);
  });

  test('migrates every dd.trigger label on one line in the trigger pass', () => {
    const migrated = migrateLegacyConfigContent(
      'docker run --label dd.trigger.include=slack.n --label dd.trigger.exclude=docker.up img\n',
      'trigger',
    );
    expect(migrated.content).toBe(
      'docker run --label dd.notification.include=slack.n --label dd.action.exclude=docker.up img\n',
    );
  });

  test.each([
    [
      'docker run --label "wud.trigger.include=docker.a, slack.b" img\n',
      'docker run --label "dd.action.include=docker.a" --label "dd.notification.include=slack.b" img\n',
    ],
    [
      "docker run -l 'wud.trigger.exclude=docker.a, slack.b' img\n",
      "docker run -l 'dd.action.exclude=docker.a' -l 'dd.notification.exclude=slack.b' img\n",
    ],
    [
      'docker run --label "wud.trigger.include=docker.a, slack.b img\n',
      'docker run --label "dd.action.include=docker.a, slack.b img\n',
    ],
  ])('a quoted flag value with spaces keeps its entries: %j', (input, expected) => {
    expect(wud(input).content).toBe(expected);
  });

  test('an agent-qualified trigger id is classified on its provider segment', () => {
    const migrated = migrateLegacyConfigContent(
      '  - dd.trigger.exclude=agent1.docker.local,agent1.slack.ops,gitlabci.build\n',
      'trigger',
    );
    expect(migrated.content).toBe(
      '  - dd.action.exclude=agent1.docker.local\n  - dd.notification.exclude=agent1.slack.ops,gitlabpipeline.build\n',
    );
  });

  test('emits only the non-empty category (an empty include label is the same as unset)', () => {
    const migrated = wud('  - wud.trigger.include=slack.n:major\n');
    expect(migrated.content).toBe('  - dd.notification.include=slack.n:major\n');
  });

  test('a bare trigger name is copied to both labels and thresholds are kept', () => {
    const migrated = wud('  - wud.trigger.include=update,docker.up:patch\n');
    expect(migrated.content).toBe(
      '  - dd.action.include=update,docker.up:patch\n  - dd.notification.include=update\n',
    );
  });

  test.each([
    '  - wud.trigger.include=${TRIGGERS}\n',
    '  wud.trigger.include: >\n',
    '  - wud.trigger.include=\n',
    '  - wud.trigger.include\n',
    '  wud.trigger.include: "slack.n\'\n',
    '  - wud.trigger.include=slack.n"\n',
  ])('an unreadable value falls back to dd.action with the value unchanged: %j', (input) => {
    const migrated = wud(input);
    expect(migrated.content).toBe(input.replace('wud.trigger.', 'dd.action.'));
    expect(migrated.labelReplacements).toBe(1);
  });

  test('a label that is not at a list/map/flag position falls back to dd.action', () => {
    const migrated = wud('  labels: wud.trigger.include: "slack.n"\n');
    expect(migrated.content).toBe('  labels: dd.action.include: "slack.n"\n');
  });

  test.each([
    ['wud', 'labels:\n  - wud.trigger.include=$' + '{TRIGGERS}\n'],
    ['trigger', 'labels: { dd.trigger.include: "$' + '{T}" }\n'],
    ['auto', 'labels: { dd.trigger.include: "$' + '{T}" }\n'],
  ])('previews but refuses to write an unclassified trigger label in %s mode', (source, input) => {
    withTempDir((cwd) => {
      const file = path.join(cwd, 'compose.yaml');
      fs.writeFileSync(file, input);
      const { io, err } = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--source', source, '--dry-run', '--file', 'compose.yaml'],
        { cwd, io },
      );
      expect(result).toBe(0);
      expect(err.join('\n')).toMatch(/compose\.yaml.*check.*notification/i);
      expect(
        runConfigMigrateCommandIfRequested(
          ['config', 'migrate', '--source', source, '--file', 'compose.yaml'],
          { cwd, io },
        ),
      ).toBe(1);
      expect(err.join('\n')).toMatch(/compose\.yaml.*classify.*manually/i);
      expect(fs.readFileSync(file, 'utf8')).toBe(input);
    });
  });

  test('warns about relying on notification defaults after an action-only include', () => {
    withTempDir((cwd) => {
      const file = path.join(cwd, 'compose.yaml');
      fs.writeFileSync(file, 'labels:\n  - wud.trigger.include=docker.local\n');
      const { io, err } = createIoCollector();
      expect(
        runConfigMigrateCommandIfRequested(
          ['config', 'migrate', '--source', 'auto', '--file', 'compose.yaml'],
          { cwd, io },
        ),
      ).toBe(0);
      expect(err.join('\n')).toMatch(/compose\.yaml.*notification.*default/i);
      expect(fs.readFileSync(file, 'utf8')).toContain('dd.action.include=docker.local');
    });
  });

  test('a commented example does not block migrating another label', () => {
    const comment = '# wud.trigger.include=$' + '{TRIGGERS}\n';
    const migrated = wud(`${comment}labels:\n  - wud.trigger.include=docker.local,slack.ops\n`);
    expect(migrated.content.startsWith(comment)).toBe(true);
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
    expect(migrated.content).toContain('dd.notification.include=slack.ops');
  });

  test('comments after an active value are left alone even when that value contains a hash', () => {
    const input = [
      'image: "registry.example/image # sample" # dd.trigger.include=${TRIGGERS}',
      'labels:',
      '  dd.trigger.include: "docker.local" # dd.trigger.exclude=sample',
      '',
    ].join('\n');
    const migrated = migrateLegacyConfigContent(input, 'trigger');
    expect(migrated.content).toBe(input.replace('  dd.trigger.include:', '  dd.action.include:'));
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('dd.trigger labels in the trigger pass split the same way', () => {
    const migrated = migrateLegacyConfigContent(
      '  - dd.trigger.exclude=docker.up,slack.n\n',
      'trigger',
    );
    expect(migrated.content).toBe(
      '  - dd.action.exclude=docker.up\n  - dd.notification.exclude=slack.n\n',
    );
  });

  test.each(['"', "'"])('migrates inline labels after a concatenated %s shell quote', (quote) => {
    const input = `docker run --env NOTE=prefix${quote} # sample${quote} --label dd.trigger.include=slack.n img # dd.trigger.exclude=example\n`;
    const migrated = migrateLegacyConfigContent(input, 'trigger');
    expect(migrated.content).toBe(input.replace('dd.trigger.include=', 'dd.notification.include='));
    expect(migrated.labelReplacements).toBe(1);
    expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
  });

  test('migrates an inline label after a shell word containing a mid-word hash', () => {
    const input = 'docker run --env TAG=v1#build --label dd.trigger.include=slack.n img\n';
    const migrated = migrateLegacyConfigContent(input, 'trigger');
    expect(migrated.content).toBe(input.replace('dd.trigger.include=', 'dd.notification.include='));
    expect(migrated.labelReplacements).toBe(1);
  });

  test.each([
    'env MODE=prod docker run --label note="release #1" --label dd.trigger.include=docker.local alpine\n',
    'env MODE=prod docker run --label note="release 1" --label dd.trigger.include=docker.local alpine\n',
  ])('migrates an inline label after an env-prefixed docker run: %s', (input) => {
    const migrated = migrateLegacyConfigContent(input, 'trigger');
    expect(migrated.content).toBe(input.replace('dd.trigger.include=', 'dd.action.include='));
    expect(migrated.labelReplacements).toBe(1);
  });

  test('leaves a shell example in a YAML plain scalar comment alone', () => {
    const input =
      "description: it's an example # docker run --label dd.trigger.include=slack.n img\n";
    const migrated = migrateLegacyConfigContent(input, 'trigger');
    expect(migrated.content).toBe(input);
    expect(migrated.labelReplacements).toBe(0);
  });

  test.each(['"', "'"])(
    'leaves YAML comments after a plain scalar containing %s intact',
    (quote) => {
      const input = [
        `description: an example (${quote}hello) # dd.trigger.include=slack.ops`,
        'labels:',
        '  dd.trigger.include: docker.local',
        '',
      ].join('\n');
      const migrated = migrateLegacyConfigContent(input, 'trigger');
      expect(migrated.content).toBe(input.replace('  dd.trigger.include:', '  dd.action.include:'));
      expect(migrated.labelReplacements).toBe(1);
      expect(migrated.hasUnclassifiedTriggerLabels).toBe(false);
    },
  );

  test('never emits DD_TRIGGER_ or *.trigger.* for a WUD 9.x fixture, and a second run is a no-op', () => {
    const fixture = [
      'WUD_SERVER_PORT=3000',
      'WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true',
      'WUD_TRIGGER_DOCKERCOMPOSE_STACK_FILE=/c.yml',
      'WUD_TRIGGER_SLACK_OPS_URL=https://x',
      'WUD_TRIGGER_GITHUBACTIONS_CI_REPO=a/b',
      'WUD_TRIGGER_GITLABCI_CI_URL=https://g',
      'WUD_TRIGGER_HOMEASSISTANT_HA_URL=http://ha',
      'WUD_AUTH_OIDC_SSO_RWGROUP=admins',
      'services:',
      '  app:',
      '    environment:',
      '      WUD_TRIGGER_SMTP_MAIL_HOST: smtp',
      '      - WUD_TRIGGER_COMMAND_RUN_CMD=ls',
      '    labels:',
      '      - wud.watch=true',
      '      - wud.trigger.include=docker.local:major,slack.ops,mqtt.broker',
      '      - wud.trigger.exclude=smtp.mail',
      '',
    ].join('\n');

    for (const source of ['wud', 'auto'] as const) {
      const first = migrateLegacyConfigContent(fixture, source);
      expect(first.content).not.toMatch(/DD_TRIGGER_/);
      expect(first.content).not.toMatch(/\.trigger\.(include|exclude)/);
      expect(first.content).not.toMatch(/WUD_TRIGGER_/);
      const second = migrateLegacyConfigContent(first.content, source);
      expect(second.content).toBe(first.content);
      expect(second.envReplacements).toBe(0);
      expect(second.labelReplacements).toBe(0);
    }
    const trigger = migrateLegacyConfigContent(migrateLegacyConfigContent(fixture, 'wud').content);
    expect(trigger.envReplacements).toBe(0);
  });

  test('classifier agrees with the startup rejection mapping for every provider directory', async () => {
    const providersDir = path.join(__dirname, '..', 'triggers', 'providers');
    const types = fs
      .readdirSync(providersDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(types.length).toBeGreaterThan(10);

    const previous = { ...process.env };
    try {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('DD_')) {
          delete process.env[key];
        }
      }
      for (const type of types) {
        process.env[`DD_TRIGGER_${type.toUpperCase()}_NAME_OPT`] = 'x';
      }
      vi.resetModules();
      const configuration = await import('./index.js');
      let message = '';
      try {
        configuration.getTriggerConfigurations();
      } catch (error) {
        message = (error as Error).message;
      }
      for (const type of types) {
        const legacyKey = `DD_TRIGGER_${type.toUpperCase()}_NAME_OPT`;
        const startupLine = message.split('\n').find((line) => line.includes(`${legacyKey} →`));
        expect(startupLine, legacyKey).toBeDefined();
        const startupTarget = startupLine?.split('→')[1].trim();
        const migrated = migrateLegacyConfigContent(`${legacyKey}=x\n`, 'trigger');
        expect(migrated.content.trim().split('=')[0]).toBe(startupTarget);
        expect(startupTarget?.startsWith('DD_ACTION_')).toBe(
          getTriggerCategoryForType(type) === 'action',
        );
      }
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in previous)) {
          delete process.env[key];
        }
      }
      Object.assign(process.env, previous);
      vi.resetModules();
    }
  });
});

describe('runConfigMigrateCommandIfRequested', () => {
  test('returns null when argv does not match config migrate command', () => {
    const result = runConfigMigrateCommandIfRequested(['--agent']);
    expect(result).toBeNull();
  });

  test('supports --help output', () => {
    const collector = createIoCollector();
    const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--help'], {
      io: collector.io,
    });

    expect(result).toBe(0);
    expect(collector.out.join('\n')).toContain('Usage: node dist/index.js config migrate');
    expect(collector.err).toEqual([]);
  });

  test('uses process stdout/stderr fallback when io is not provided', () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      expect(runConfigMigrateCommandIfRequested(['config', 'migrate', '--help'])).toBe(0);
      expect(runConfigMigrateCommandIfRequested(['config', 'migrate', '--unknown'])).toBe(1);
      expect(stdoutSpy).toHaveBeenCalledWith(
        expect.stringContaining('Usage: node dist/index.js config migrate'),
      );
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('Error: Unknown argument'));
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });

  test('supports -h short help flag', () => {
    const collector = createIoCollector();
    const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '-h'], {
      io: collector.io,
    });

    expect(result).toBe(0);
    expect(collector.out.join('\n')).toContain('Usage: node dist/index.js config migrate');
    expect(collector.err).toEqual([]);
  });

  test('returns error for unknown arguments', () => {
    const collector = createIoCollector();
    const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--nope'], {
      io: collector.io,
    });

    expect(result).toBe(1);
    expect(collector.err[0]).toContain('Unknown argument: --nope');
  });

  test('returns error when --file is missing a value', () => {
    const collector = createIoCollector();
    const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file'], {
      io: collector.io,
    });

    expect(result).toBe(1);
    expect(collector.err.join('\n')).toContain('--file requires a path value');
  });

  test('returns error when --source is missing a value', () => {
    const collector = createIoCollector();
    const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--source'], {
      io: collector.io,
    });

    expect(result).toBe(1);
    expect(collector.err.join('\n')).toContain('--source requires a value');
  });

  test('returns error for unsupported migration source', () => {
    const collector = createIoCollector();
    const result = runConfigMigrateCommandIfRequested(
      ['config', 'migrate', '--source', 'invalid'],
      {
        io: collector.io,
      },
    );

    expect(result).toBe(1);
    expect(collector.err[0]).toContain('Unsupported source');
  });

  test('reports when no candidate config files exist', () => {
    withTempDir((tempDir) => {
      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(result).toBe(0);
      expect(collector.out.join('\n')).toContain('No config files found to migrate.');
    });
  });

  test('reports explicitly requested missing files with comma-space separator', () => {
    // Kills StringLiteral line 613: join('') vs join(', ')
    withTempDir((tempDir) => {
      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', 'missing.env', '--file', 'also-missing.env'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      expect(result).toBe(0);
      expect(collector.out.join('\n')).toContain('No config files found to migrate.');
      // Files should be listed with ", " separator not concatenated together
      expect(collector.out.join('\n')).toContain('Checked files: missing.env, also-missing.env');
    });
  });

  test('does not use existsSync pre-checks before migrating files', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation(() => {
        throw new Error('existsSync should not be called');
      });

      const collector = createIoCollector();
      let result: number | null;
      try {
        result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
          cwd: tempDir,
          io: collector.io,
        });
      } finally {
        existsSpy.mockRestore();
      }

      expect(result).toBe(0);
      expect(fs.readFileSync(envPath, 'utf-8')).toContain('DD_SERVER_HOST=localhost');
    });
  });

  test('rejects --file paths that escape the current working directory', () => {
    withTempDir((tempDir) => {
      const workspaceDir = path.join(tempDir, 'workspace');
      const outsidePath = path.join(tempDir, 'outside.env');
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.writeFileSync(outsidePath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', '../outside.env'],
        {
          cwd: workspaceDir,
          io: collector.io,
        },
      );

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('must stay inside');
      expect(fs.readFileSync(outsidePath, 'utf-8')).toBe('WUD_SERVER_HOST=localhost\n');
    });
  });

  test('error message mentions --file path label when path escapes cwd', () => {
    // Kills ObjectLiteral/StringLiteral lines 427-428: label: '--file path' vs label: ''
    // The label controls what appears in the error message from resolveConfiguredPathWithinBase
    withTempDir((tempDir) => {
      const workspaceDir = path.join(tempDir, 'workspace');
      fs.mkdirSync(workspaceDir, { recursive: true });

      const collector = createIoCollector();
      runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '../escape.env'], {
        cwd: workspaceDir,
        io: collector.io,
      });

      // The label '--file path' should appear in the error message
      expect(collector.err.join('\n')).toContain('--file path');
    });
  });

  test('rejects absolute --file paths', () => {
    withTempDir((tempDir) => {
      const absolutePath = path.join(tempDir, '.env');
      fs.writeFileSync(absolutePath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', absolutePath],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('must be a relative path');
      expect(fs.readFileSync(absolutePath, 'utf-8')).toBe('WUD_SERVER_HOST=localhost\n');
    });
  });

  test('supports dry-run without modifying files', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      const original = 'WUD_SERVER_HOST=localhost\n';
      fs.writeFileSync(envPath, original, 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--dry-run', '--file', '.env'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      expect(result).toBe(0);
      expect(fs.readFileSync(envPath, 'utf-8')).toBe(original);
      expect(collector.out.join('\n')).toContain('DRY-RUN');
      expect(collector.out.join('\n')).toContain('Dry-run mode: no files were modified.');
    });
  });

  test('treats empty files as unchanged and reports summary', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, '', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(result).toBe(0);
      expect(fs.readFileSync(envPath, 'utf-8')).toBe('');
      expect(collector.out.join('\n')).toContain(`UNCHANGED ${envPath}`);
      expect(collector.out.join('\n')).toContain(
        'Summary: scanned=1, updated=0, missing=0, env_rewrites=0, label_rewrites=0',
      );
    });
  });

  test('prints resolved file path in UNCHANGED output', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'DD_SERVER_HOST=localhost\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(result).toBe(0);
      expect(collector.out.join('\n')).toContain(`UNCHANGED ${envPath}`);
    });
  });

  test('rejects symlinked config files', () => {
    withTempDir((tempDir) => {
      const sourcePath = path.join(tempDir, '.env.source');
      const symlinkPath = path.join(tempDir, '.env');
      const original = 'WUD_SERVER_HOST=localhost\n';
      fs.writeFileSync(sourcePath, original, 'utf-8');
      fs.symlinkSync(sourcePath, symlinkPath);

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(result).toBe(0);
      expect(fs.readFileSync(sourcePath, 'utf-8')).toBe(original);
      expect(collector.err.join('\n')).toContain('Refusing to process symlink');
      expect(collector.out.join('\n')).toContain('No config files found to migrate.');
    });
  });

  test('writes migrated content in normal mode', () => {
    withTempDir((tempDir) => {
      const composePath = path.join(tempDir, 'compose.yaml');
      fs.writeFileSync(
        composePath,
        [
          'services:',
          '  app:',
          '    environment:',
          '      WUD_SERVER_HOST: localhost',
          '    labels:',
          '      - wud.watch=true',
          '',
        ].join('\n'),
        'utf-8',
      );

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', 'compose.yaml'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      const migrated = fs.readFileSync(composePath, 'utf-8');
      expect(result).toBe(0);
      expect(migrated).toContain('DD_SERVER_HOST: localhost');
      expect(migrated).toContain('dd.watch=true');
      expect(collector.out.join('\n')).toContain('UPDATED');
    });
  });

  test('supports watchtower-only migration source', () => {
    withTempDir((tempDir) => {
      const composePath = path.join(tempDir, 'compose.yaml');
      fs.writeFileSync(
        composePath,
        [
          'services:',
          '  app:',
          '    environment:',
          '      WUD_SERVER_HOST: localhost',
          '    labels:',
          '      - com.centurylinklabs.watchtower.enable=true',
          '',
        ].join('\n'),
        'utf-8',
      );

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--source', 'watchtower', '--file', 'compose.yaml'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      const migrated = fs.readFileSync(composePath, 'utf-8');
      expect(result).toBe(0);
      expect(migrated).toContain('WUD_SERVER_HOST: localhost');
      expect(migrated).toContain('dd.watch=true');
      expect(collector.out.join('\n')).toContain('UPDATED');
    });
  });

  test('supports trigger-only migration source', () => {
    withTempDir((tempDir) => {
      const composePath = path.join(tempDir, 'compose.yaml');
      fs.writeFileSync(
        composePath,
        [
          'services:',
          '  app:',
          '    environment:',
          '      DD_TRIGGER_SLACK_NOTIFY_URL: https://hooks.example.com',
          '    labels:',
          '      - dd.trigger.include=slack.notify:major',
          '',
        ].join('\n'),
        'utf-8',
      );

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--source', 'trigger', '--file', 'compose.yaml'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      const migrated = fs.readFileSync(composePath, 'utf-8');
      expect(result).toBe(0);
      expect(migrated).toContain('DD_NOTIFICATION_SLACK_NOTIFY_URL: https://hooks.example.com');
      expect(migrated).toContain('dd.notification.include=slack.notify:major');
      expect(collector.out.join('\n')).toContain('UPDATED');
    });
  });

  test('returns a user-friendly error when reading a file fails', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        const error = new Error('permission denied');
        (error as NodeJS.ErrnoException).code = 'EACCES';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      readSpy.mockRestore();

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('Failed to read');
      expect(collector.err.join('\n')).toContain(envPath);
      expect(collector.err.join('\n')).toContain('permission denied');
    });
  });

  test('returns a user-friendly error when inspecting file metadata fails', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw 'metadata unavailable';
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('Failed to inspect');
      expect(collector.err.join('\n')).toContain('metadata unavailable');
    });
  });

  test('returns a user-friendly error when writing a file fails', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => {
        const error = new Error('no space left on device');
        (error as NodeJS.ErrnoException).code = 'ENOSPC';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      writeSpy.mockRestore();

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('Failed to write');
      expect(collector.err.join('\n')).toContain(envPath);
      expect(collector.err.join('\n')).toContain('no space left on device');
    });
  });

  test('returns write failed when writeSync reports zero bytes written', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => 0);

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      writeSpy.mockRestore();

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('Failed to write');
      expect(collector.err.join('\n')).toContain('write failed');
    });
  });

  test('treats ENOENT while reading an opened file as missing and continues', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        const error = new Error('file disappeared');
        (error as NodeJS.ErrnoException).code = 'ENOENT';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      readSpy.mockRestore();

      expect(result).toBe(0);
      expect(collector.out.join('\n')).toContain('No config files found to migrate.');
      expect(collector.out.join('\n')).toContain('Checked files: .env');
    });
  });

  test('returns null when argv[0] is config but argv[1] is not migrate', () => {
    // Kills: argv[0] === 'config' && true (ConditionalExpression line 401)
    const result = runConfigMigrateCommandIfRequested(['config', 'update']);
    expect(result).toBeNull();
  });

  test('returns null when argv[0] is not config', () => {
    // Kills: true && argv[1] === 'migrate' (ConditionalExpression line 401)
    const result = runConfigMigrateCommandIfRequested(['noconfig', 'migrate']);
    expect(result).toBeNull();
  });

  test('returns null when argv is empty', () => {
    const result = runConfigMigrateCommandIfRequested([]);
    expect(result).toBeNull();
  });

  test('returns null when argv has only one element', () => {
    const result = runConfigMigrateCommandIfRequested(['config']);
    expect(result).toBeNull();
  });

  test('help output contains all expected text lines including Options header and blank lines', () => {
    const collector = createIoCollector();
    runConfigMigrateCommandIfRequested(['config', 'migrate', '--help'], { io: collector.io });
    const out = collector.out.join('\n');
    // Check exact non-empty lines to kill StringLiteral mutants (lines 261, 263, 264-267, 268)
    expect(out).toContain('--file <path>   Migrate a specific file');
    expect(out).toContain('--dry-run       Show what would change without writing files');
    expect(out).toContain('Options:');
    expect(out).toContain('Migrates legacy config inputs');
    expect(out).toContain('--help          Show this help');
    // source list uses ", " separator (kills line 267:82 StringLiteral join("") mutant)
    expect(out).toContain('auto, wud, watchtower, trigger');
    // blank lines appear in the output (kills line 261, 263 StringLiteral mutants)
    // Help output has blank lines between Usage, description, and Options sections
    // Check for at least 2 blank lines in help (after Usage line and after description)
    const blankCount = collector.out.filter((line) => line === '').length;
    expect(blankCount).toBeGreaterThanOrEqual(2);
    // Verify blank lines are in correct positions (after Usage line and after description)
    const usageIdx = collector.out.findIndex((l) => l.includes('Usage:'));
    const optionsIdx = collector.out.indexOf('Options:');
    expect(collector.out[usageIdx + 1]).toBe(''); // blank line after Usage
    expect(collector.out[optionsIdx - 1]).toBe(''); // blank line before Options
  });

  test('--source auto is accepted and uses auto migration', () => {
    // Kills ConditionalExpression line 219: normalized === 'auto' || false
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--source', 'auto', '--file', '.env'],
        { cwd: tempDir, io: collector.io },
      );

      expect(result).toBe(0);
      expect(fs.readFileSync(envPath, 'utf-8')).toContain('DD_SERVER_PORT=3000');
    });
  });

  test('--source wud is accepted and uses wud migration', () => {
    // Kills ConditionalExpression line 220: normalized === 'wud' || false
    withTempDir((tempDir) => {
      const composePath = path.join(tempDir, 'compose.yml');
      fs.writeFileSync(
        composePath,
        'WUD_SERVER_PORT=3000\ncom.centurylinklabs.watchtower.enable: "true"\n',
        'utf-8',
      );

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--source', 'wud', '--file', 'compose.yml'],
        { cwd: tempDir, io: collector.io },
      );

      expect(result).toBe(0);
      const content = fs.readFileSync(composePath, 'utf-8');
      // wud source should replace WUD_ vars
      expect(content).toContain('DD_SERVER_PORT=3000');
      // but NOT watchtower labels
      expect(content).toContain('com.centurylinklabs.watchtower.enable: "true"');
    });
  });

  test('unsupported source error mentions sources separated by comma-space', () => {
    // Kills StringLiteral line 325: join("") vs join(", ")
    const collector = createIoCollector();
    runConfigMigrateCommandIfRequested(['config', 'migrate', '--source', 'legacy'], {
      io: collector.io,
    });
    // Error should list: auto, wud, watchtower, trigger (with ", " separator)
    expect(collector.err.join('\n')).toContain('auto, wud, watchtower, trigger');
  });

  test('unsupported source error mentions supported sources list', () => {
    const collector = createIoCollector();
    runConfigMigrateCommandIfRequested(['config', 'migrate', '--source', 'legacy'], {
      io: collector.io,
    });
    expect(collector.err.join('\n')).toContain('Supported:');
    expect(collector.err.join('\n')).toContain('auto');
  });

  test('--file with a dash-prefixed value is rejected as missing value', () => {
    const collector = createIoCollector();
    const result = runConfigMigrateCommandIfRequested(
      ['config', 'migrate', '--file', '-not-a-file'],
      { io: collector.io },
    );
    expect(result).toBe(1);
    expect(collector.err.join('\n')).toContain('--file requires a path value');
  });

  test('uses default candidate files when no --file specified', () => {
    withTempDir((tempDir) => {
      // Write to a default candidate file name
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(result).toBe(0);
      expect(fs.readFileSync(envPath, 'utf-8')).toContain('DD_SERVER_PORT=3000');
    });
  });

  test('prints checked defaults with comma-space separator and no --file specified', () => {
    // Kills StringLiteral line 617: join('') vs join(', ')
    withTempDir((tempDir) => {
      const collector = createIoCollector();
      runConfigMigrateCommandIfRequested(['config', 'migrate'], {
        cwd: tempDir,
        io: collector.io,
      });
      const out = collector.out.join('\n');
      // Default candidates should be comma-space separated (e.g. ".env, .env.local, ...")
      expect(out).toContain('.env, .env.local');
      expect(out).toContain('use --file to target specific files');
    });
  });

  test('error from opening file with ENOTDIR is treated as missing', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        const error = new Error('not a directory');
        (error as NodeJS.ErrnoException).code = 'ENOTDIR';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      expect(result).toBe(0);
      expect(collector.out.join('\n')).toContain('No config files found');
    });
  });

  test('error from opening file with ELOOP is treated as symlink', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        const error = new Error('too many levels of symbolic links');
        (error as NodeJS.ErrnoException).code = 'ELOOP';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      expect(result).toBe(0);
      expect(collector.err.join('\n')).toContain('Refusing to process symlink');
    });
  });

  test('error from opening file with non-object is reported as inspect failure', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw 42; // non-object, non-Error primitive
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('Failed to inspect');
    });
  });

  test('isMissingPathError returns false for null/non-object errors', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      // Throw null — should not be treated as missing/symlink
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw null;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('Failed to inspect');
    });
  });

  test('ENOENT error from openSync is treated as missing (not symlink)', () => {
    // Kills ConditionalExpression line 377: return errorCode === 'ELOOP' => return true
    // If isSymlinkPathError always returned true, ENOENT would be treated as symlink
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        const error = new Error('no such file');
        (error as NodeJS.ErrnoException).code = 'ENOENT';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      // Should be treated as missing (not symlink — no 'Refusing to process symlink' message)
      expect(result).toBe(0);
      expect(collector.err.join('\n')).not.toContain('Refusing to process symlink');
      expect(collector.out.join('\n')).toContain('No config files found');
    });
  });

  test('EACCES error from openSync is NOT treated as symlink (kills return true mutant)', () => {
    // Kills ConditionalExpression line 377: return errorCode === 'ELOOP' => return true
    // With return true, EACCES would be treated as symlink instead of error
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        const error = new Error('permission denied');
        (error as NodeJS.ErrnoException).code = 'EACCES';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      // EACCES is a real error (not missing, not symlink)
      expect(result).toBe(1);
      expect(collector.err.join('\n')).not.toContain('Refusing to process symlink');
      expect(collector.err.join('\n')).toContain('Failed to inspect');
    });
  });

  test('isSymlinkPathError returns false for non-object errors (typeof check)', () => {
    // Kills ConditionalExpression line 373:17 — typeof error !== 'object' || false
    // Throw a string — it's not an object, so isSymlinkPathError should return false
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      // ENOENT string throw won't trigger symlink path
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw 'some string error'; // string, not object
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      openSpy.mockRestore();

      // A string throw hits 'error' branch (not missing or symlink)
      expect(result).toBe(1);
      expect(collector.err.join('\n')).not.toContain('Refusing to process symlink');
    });
  });

  test('isMissingPathError returns false for non-object errors (typeof check)', () => {
    // Kills ConditionalExpression line 365:17 — typeof error !== 'object' || false
    // Throw a non-null non-object (string) to verify it's not treated as missing
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      // Throw a number — not an object, should not be treated as ENOENT
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        throw 99; // number, not object
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      readSpy.mockRestore();

      // Should be treated as a read error, not missing
      expect(result).toBe(1);
      expect(collector.err.join('\n')).toContain('Failed to read');
    });
  });

  test('formatCliErrorMessage returns message from Error objects', () => {
    // Kills BlockStatement line 358: if (error instanceof Error && error.message) {}
    // The block is responsible for returning error.message — without it, would return String(error)
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      const specificMessage = 'disk quota exceeded (specific error message)';
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        throw new Error(specificMessage);
      });

      const collector = createIoCollector();
      runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      readSpy.mockRestore();

      // The specific error message should appear (not "[object Error]" or similar)
      expect(collector.err.join('\n')).toContain(specificMessage);
    });
  });

  test('ENOENT while reading opened file is treated as missing (reads ENOENT error code)', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

      // readFileSync throws ENOTDIR (also a missing-path code)
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        const error = new Error('not a directory');
        (error as NodeJS.ErrnoException).code = 'ENOTDIR';
        throw error;
      });

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      readSpy.mockRestore();

      expect(result).toBe(0);
      expect(collector.out.join('\n')).toContain('No config files found');
    });
  });

  test('writes migrated content fully (write loop correctness)', () => {
    // Kills ArithmeticOperator line 390: payload.length + bytesWritten (wrong) vs - bytesWritten
    // With the wrong arithmetic, the write loop would write duplicated/corrupt data
    withTempDir((tempDir) => {
      // Large enough to ensure write completeness matters
      const lines = Array.from({ length: 100 }, (_, i) => `WUD_VAR_${i}=value${i}`).join('\n');
      const composePath = path.join(tempDir, '.env');
      fs.writeFileSync(composePath, lines, 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(result).toBe(0);
      const written = fs.readFileSync(composePath, 'utf-8');
      // All 100 vars should be correctly migrated
      expect(written).toContain('DD_VAR_0=value0');
      expect(written).toContain('DD_VAR_99=value99');
      // The file should not contain the original WUD_ prefix (correct write)
      expect(written).not.toContain('WUD_VAR_0=value0');
      expect(collector.out.join('\n')).toContain('env=100');
    });
  });

  test('summary output starts with an empty line followed by Summary:', () => {
    // Kills StringLiteral line 622: io.out('') => io.out("Stryker was here!")
    // The summary starts with a blank line then the Summary: line
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      // Find the '' entry and ensure it precedes 'Summary:'
      const emptyLineIdx = collector.out.indexOf('');
      const summaryIdx = collector.out.findIndex((line) => line.startsWith('Summary:'));
      expect(emptyLineIdx).toBeGreaterThanOrEqual(0);
      expect(summaryIdx).toBeGreaterThan(emptyLineIdx);
    });
  });

  test('summary output includes all stat fields with correct values', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(
        envPath,
        ['WUD_SERVER_PORT=3000', 'labels:', '  - wud.watch=true', ''].join('\n'),
        'utf-8',
      );

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(result).toBe(0);
      const out = collector.out.join('\n');
      expect(out).toContain('scanned=1');
      expect(out).toContain('updated=1');
      expect(out).toContain('missing=0');
      expect(out).toContain('env_rewrites=1');
      expect(out).toContain('label_rewrites=1');
    });
  });

  test('summary does not print dry-run message in normal mode', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      runConfigMigrateCommandIfRequested(['config', 'migrate', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(collector.out.join('\n')).not.toContain('Dry-run mode');
    });
  });

  test('dry-run summary prints dry-run message', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      runConfigMigrateCommandIfRequested(['config', 'migrate', '--dry-run', '--file', '.env'], {
        cwd: tempDir,
        io: collector.io,
      });

      expect(collector.out.join('\n')).toContain('Dry-run mode: no files were modified.');
    });
  });

  test('stats correctly accumulates missingFiles count', () => {
    withTempDir((tempDir) => {
      // One real file + one missing file; missing count should be 1
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', '.env', '--file', 'nonexistent.env'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      expect(result).toBe(0);
      const out = collector.out.join('\n');
      expect(out).toContain('scanned=1');
      expect(out).toContain('missing=1');
    });
  });

  test('stats correctly tracks updatedFiles separately from scannedFiles', () => {
    withTempDir((tempDir) => {
      const needsMigration = path.join(tempDir, '.env');
      const alreadyMigrated = path.join(tempDir, '.env.local');
      fs.writeFileSync(needsMigration, 'WUD_SERVER_PORT=3000\n', 'utf-8');
      fs.writeFileSync(alreadyMigrated, 'DD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', '.env', '--file', '.env.local'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      expect(result).toBe(0);
      const out = collector.out.join('\n');
      expect(out).toContain('scanned=2');
      expect(out).toContain('updated=1');
    });
  });

  test('stats accumulates envReplacements and labelReplacements across files', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      const composePath = path.join(tempDir, 'compose.yml');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');
      fs.writeFileSync(
        composePath,
        ['services:', '  app:', '    labels:', '      - wud.watch=true', ''].join('\n'),
        'utf-8',
      );

      const collector = createIoCollector();
      runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', '.env', '--file', 'compose.yml'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      const out = collector.out.join('\n');
      // 1 env from .env + 1 label from compose.yml
      expect(out).toContain('env_rewrites=1');
      expect(out).toContain('label_rewrites=1');
    });
  });

  test('deduplicates files when the same path is specified twice', () => {
    withTempDir((tempDir) => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'WUD_SERVER_PORT=3000\n', 'utf-8');

      const collector = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', '.env', '--file', '.env'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      expect(result).toBe(0);
      // Should process file exactly once (deduplication via Set)
      const out = collector.out.join('\n');
      expect(out).toContain('scanned=1');
      // File content should only be migrated once
      expect(fs.readFileSync(envPath, 'utf-8')).toContain('DD_SERVER_PORT=3000');
    });
  });

  test('falls back to zero when O_NOFOLLOW is unavailable', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-migrate-'));
    tempDirsToCleanup.push(tempDir);
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(envPath, 'WUD_SERVER_HOST=localhost\n', 'utf-8');

    vi.resetModules();
    try {
      vi.doMock('node:fs', async () => {
        const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
        const fsWithNoFollowFallback = {
          ...actual,
          constants: {
            ...actual.constants,
            O_NOFOLLOW: 0,
          },
        };
        return {
          ...actual,
          default: fsWithNoFollowFallback,
        };
      });

      const migrateCli = await import('./migrate-cli.js');
      const collector = createIoCollector();
      const result = migrateCli.runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--file', '.env'],
        {
          cwd: tempDir,
          io: collector.io,
        },
      );

      expect(result).toBe(0);
      expect(fs.readFileSync(envPath, 'utf-8')).toContain('DD_SERVER_HOST=localhost');
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});

describe('WUD migration edge cases', () => {
  const wud = (content: string) => migrateLegacyConfigContent(content, 'wud');
  const trigger = (content: string) => migrateLegacyConfigContent(content, 'trigger');

  describe('GitHub Actions owner and repo', () => {
    test('merges the owner and repo pair into one owner/repo repository value', () => {
      const migrated = wud(
        'WUD_TRIGGER_GITHUBACTIONS_CI_OWNER=me\nWUD_TRIGGER_GITHUBACTIONS_CI_REPO=app\nWUD_TRIGGER_GITHUBACTIONS_CI_AUTH_TOKEN=x\n',
      );
      expect(migrated.content).toBe(
        'DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY=me/app\nDD_NOTIFICATION_GITHUBDISPATCH_CI_AUTH_TOKEN=x\n',
      );
    });

    test.each([
      [
        '  environment:\n    WUD_TRIGGER_GITHUBACTIONS_CI_REPO: "app"\n    WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: "me"\n',
        '  environment:\n    DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: "me/app"\n',
      ],
      [
        '  - WUD_TRIGGER_GITHUBACTIONS_CI_OWNER=me\n  - WUD_TRIGGER_GITHUBACTIONS_CI_REPO=app',
        '  - DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY=me/app',
      ],
    ])('handles compose map and list styles: %j', (input, expected) => {
      expect(wud(input).content).toBe(expected);
    });

    test('leaves a lone owner or repo option renamed but unmerged', () => {
      expect(wud('WUD_TRIGGER_GITHUBACTIONS_CI_REPO=app\n').content).toBe(
        'DD_NOTIFICATION_GITHUBDISPATCH_CI_REPO=app\n',
      );
      expect(wud('WUD_TRIGGER_GITHUBACTIONS_CI_OWNER=me\n').content).toBe(
        'DD_NOTIFICATION_GITHUBDISPATCH_CI_OWNER=me\n',
      );
    });

    test('keeps same-named triggers in separate compose services apart', () => {
      const input = [
        'services:',
        '  web:',
        '    environment:',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '  worker:',
        '    environment:',
        '      - WUD_TRIGGER_GITHUBACTIONS_CI_OWNER=beta',
        '      - WUD_TRIGGER_GITHUBACTIONS_CI_REPO=worker',
        '',
      ].join('\n');
      expect(wud(input).content).toBe(
        [
          'services:',
          '  web:',
          '    environment:',
          '      DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web',
          '  worker:',
          '    environment:',
          '      - DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY=beta/worker',
          '',
        ].join('\n'),
      );
    });

    test('pairs an owner inherited through a merge key with the service repo', () => {
      const input = [
        'x-env: &shared',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        '  KEEP: value',
        'services:',
        '  web:',
        '    environment:',
        '      <<: *shared',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '  api:',
        '    environment:',
        '      <<: [*shared]',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: api',
        '',
      ].join('\n');
      expect(wud(input).content).toBe(
        [
          'x-env: &shared',
          '  KEEP: value',
          'services:',
          '  web:',
          '    environment:',
          '      <<: *shared',
          '      DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web',
          '  api:',
          '    environment:',
          '      <<: [*shared]',
          '      DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/api',
          '',
        ].join('\n'),
      );
    });

    test('keeps an inherited owner in the anchor when one inheritor cannot pair it', () => {
      const input = [
        'x-env: &shared',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'services:',
        '  web:',
        '    environment:',
        '      <<: *shared',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '  other:',
        '    environment:',
        '      <<: *shared',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toContain('  DD_NOTIFICATION_GITHUBDISPATCH_CI_OWNER: alpha');
      expect(migrated).toContain('DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web');
    });

    test('pairs an inherited repo with a local owner and leaves a fully paired anchor alone', () => {
      const input = [
        'x-env: &shared',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        'x-full: &full',
        '  WUD_TRIGGER_GITHUBACTIONS_DEP_OWNER: o',
        '  WUD_TRIGGER_GITHUBACTIONS_DEP_REPO: r',
        'services:',
        '  web:',
        '    environment:',
        '      <<: *shared',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        '  svc:',
        '    environment:',
        '      <<: *full',
        '      WUD_TRIGGER_GITHUBACTIONS_DEP_REPO: own',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).not.toContain('CI_REPO:');
      expect(migrated).toContain('DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web');
      expect(migrated).toContain('DD_NOTIFICATION_GITHUBDISPATCH_DEP_REPOSITORY: o/r');
    });

    test('converts a local repo override of a fully paired anchor', () => {
      const input = [
        'x-full: &full',
        '  WUD_TRIGGER_GITHUBACTIONS_DEP_OWNER: o',
        '  WUD_TRIGGER_GITHUBACTIONS_DEP_REPO: r',
        'services:',
        '  svc:',
        '    environment:',
        '      <<: *full',
        '      WUD_TRIGGER_GITHUBACTIONS_DEP_REPO: own',
        '  plain:',
        '    environment:',
        '      <<: *full',
        '',
      ].join('\n');
      expect(wud(input).content).toBe(
        [
          'x-full: &full',
          '  DD_NOTIFICATION_GITHUBDISPATCH_DEP_REPOSITORY: o/r',
          'services:',
          '  svc:',
          '    environment:',
          '      <<: *full',
          '      DD_NOTIFICATION_GITHUBDISPATCH_DEP_REPOSITORY: o/own',
          '  plain:',
          '    environment:',
          '      <<: *full',
          '',
        ].join('\n'),
      );
    });

    test('keeps the repository generated for an anchored environment another service merges', () => {
      const input = [
        'x-owner: &owner',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'services:',
        '  web:',
        '    environment: &base',
        '      <<: *owner',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '  api:',
        '    environment:',
        '      <<: *base',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toContain(
        '      <<: *owner\n      DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web',
      );
      expect(migrated).not.toContain('CI_REPO:');
      expect(migrated).not.toContain('CI_OWNER:');
    });

    test('keeps an anchor as an empty map when its last option is merged away', () => {
      const input = [
        'x-owner: &owner',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'services:',
        '  web:',
        '    environment:',
        '      <<: *owner',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toBe(
        [
          'x-owner: &owner {}',
          'services:',
          '  web:',
          '    environment:',
          '      <<: *owner',
          '      DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web',
          '',
        ].join('\n'),
      );
      const doc = parseDocument(migrated);
      expect(doc.errors).toEqual([]);
      expect(doc.toJS()['x-owner']).toEqual({});
    });

    test('restores every emptied anchor and leaves an anchor that was already empty alone', () => {
      const input = [
        'x-owner: &owner',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'x-other: &other',
        '  WUD_TRIGGER_GITHUBACTIONS_DEP_OWNER: beta',
        'x-blank: &blank',
        'services:',
        '  web:',
        '    environment:',
        '      <<: [*owner, *other, *blank]',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '      WUD_TRIGGER_GITHUBACTIONS_DEP_REPO: dep',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toContain('x-owner: &owner {}\n');
      expect(migrated).toContain('x-other: &other {}\n');
      expect(migrated).toContain('x-blank: &blank\n');
      expect(parseDocument(migrated).errors).toEqual([]);
    });

    test('keeps a comment after an emptied anchor separated from the restored map', () => {
      const input = [
        'x-owner: &owner\t # shared owner',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'services:',
        '  web:',
        '    environment:',
        '      <<: *owner',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toContain('x-owner: &owner {}\t # shared owner\n');
      const doc = parseDocument(migrated);
      expect(doc.errors).toEqual([]);
      expect(doc.toJS()['x-owner']).toEqual({});
    });

    test('keeps CRLF line breaks when it removes a merged-away option', () => {
      const input = [
        'x-owner: &owner',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'services:',
        '  web:',
        '    environment:',
        '      <<: *owner',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '',
      ].join('\r\n');
      const migrated = wud(input).content;
      expect(migrated).toBe(
        [
          'x-owner: &owner {}',
          'services:',
          '  web:',
          '    environment:',
          '      <<: *owner',
          '      DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web',
          '',
        ].join('\r\n'),
      );
      expect(parseDocument(migrated).errors).toEqual([]);
    });

    test('matches a reused anchor name by occurrence, not by name', () => {
      const input = [
        'x-owner: &owner',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'services:',
        '  web:',
        '    environment:',
        '      <<: *owner',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '---',
        'x-owner: &owner',
        'other: 1',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toBe(
        [
          'x-owner: &owner {}',
          'services:',
          '  web:',
          '    environment:',
          '      <<: *owner',
          '      DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web',
          '---',
          'x-owner: &owner',
          'other: 1',
          '',
        ].join('\n'),
      );
    });

    test('leaves options alone when owner and repo are both inherited from different anchors', () => {
      const input = [
        'x-owner: &owner',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        'x-repo: &repo',
        '  WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        'services:',
        '  web:',
        '    environment:',
        '      <<: [*owner, *repo]',
        '      KEEP: value',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toContain('DD_NOTIFICATION_GITHUBDISPATCH_CI_OWNER: alpha');
      expect(migrated).toContain('DD_NOTIFICATION_GITHUBDISPATCH_CI_REPO: web');
      expect(migrated).not.toContain('REPOSITORY');
    });

    test('tolerates inline and empty merge keys next to a pair', () => {
      const input = [
        'services:',
        '  web:',
        '    environment:',
        '      <<: { KEEP: value }',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: web',
        '  other:',
        '    environment:',
        '      <<:',
        '',
      ].join('\n');
      expect(wud(input).content).toContain(
        'DD_NOTIFICATION_GITHUBDISPATCH_CI_REPOSITORY: alpha/web',
      );
    });

    test('does not pair an owner in one compose service with a repo in another', () => {
      const input = [
        'services:',
        '  web:',
        '    environment:',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_OWNER: alpha',
        '  worker:',
        '    environment:',
        '      WUD_TRIGGER_GITHUBACTIONS_CI_REPO: worker',
        '',
      ].join('\n');
      const migrated = wud(input).content;
      expect(migrated).toContain('DD_NOTIFICATION_GITHUBDISPATCH_CI_OWNER: alpha');
      expect(migrated).toContain('DD_NOTIFICATION_GITHUBDISPATCH_CI_REPO: worker');
    });

    test('does not pair options from different triggers', () => {
      const input = 'WUD_TRIGGER_GITHUBACTIONS_A_OWNER=me\nWUD_TRIGGER_GITHUBACTIONS_B_REPO=app\n';
      expect(wud(input).content).toBe(
        'DD_NOTIFICATION_GITHUBDISPATCH_A_OWNER=me\nDD_NOTIFICATION_GITHUBDISPATCH_B_REPO=app\n',
      );
    });
  });

  test('looks the provider rename up by own key, not through Object.prototype', () => {
    expect(trigger('DD_TRIGGER_CONSTRUCTOR_N_X=1\n').content).toBe(
      'DD_NOTIFICATION_CONSTRUCTOR_N_X=1\n',
    );
    expect(wud('WUD_TRIGGER_TOSTRING_N_X=1\n').content).toBe('DD_NOTIFICATION_TOSTRING_N_X=1\n');
  });

  describe('environment collisions', () => {
    test.each([
      'environment:\n  DD_TRIGGER_SLACK_OPS_URL: a\n  DD_NOTIFICATION_SLACK_OPS_URL: b\n',
      'environment:\n  - DD_TRIGGER_SLACK_OPS_URL=a\n  - DD_NOTIFICATION_SLACK_OPS_URL=b\n',
    ])('refuses to write a duplicate environment key: %j', (input) => {
      expect(() => trigger(input)).toThrow(/duplicate DD_NOTIFICATION_SLACK_OPS_URL/);
    });

    test('the same key in two services stays valid', () => {
      const input =
        'a:\n  environment:\n    DD_TRIGGER_SLACK_OPS_URL: a\nb:\n  environment:\n    DD_NOTIFICATION_SLACK_OPS_URL: b\n';
      expect(trigger(input).content).toBe(
        'a:\n  environment:\n    DD_NOTIFICATION_SLACK_OPS_URL: a\nb:\n  environment:\n    DD_NOTIFICATION_SLACK_OPS_URL: b\n',
      );
    });

    test('an environment list entry that is not a string is ignored', () => {
      expect(trigger('environment:\n  - 1\n  - DD_TRIGGER_SLACK_OPS_URL=a\n').envReplacements).toBe(
        1,
      );
    });

    test('a label list collision is still refused', () => {
      expect(() =>
        trigger(
          'labels:\n  - dd.trigger.include=docker.local,slack.ops\n  - dd.notification.include=smtp.mail\n',
        ),
      ).toThrow(/duplicate dd\.notification\.include/);
    });

    test('a labels map collision is still refused', () => {
      expect(() =>
        trigger(
          'labels:\n  dd.notification.include: smtp.mail\n  dd.trigger.include: docker.local,slack.ops\n',
        ),
      ).toThrow(/duplicate dd\.notification\.include/);
    });

    test.each([
      'environment:\n  WUD_WATCHER_LOCAL_HOST: a\n  DD_WATCHER_LOCAL_HOST: b\n',
      'environment:\n  - DD_WATCHER_LOCAL_HOST=b\n  - WUD_WATCHER_LOCAL_HOST=a\n',
    ])('refuses a WUD key that collides with a Drydock key: %j', (input) => {
      expect(() => wud(input)).toThrow(/duplicate DD_WATCHER_LOCAL_HOST/);
    });

    test.each([
      [
        'trigger',
        'DD_TRIGGER_SLACK_OPS_URL=a\nDD_NOTIFICATION_SLACK_OPS_URL=b\n',
        'DD_NOTIFICATION_SLACK_OPS_URL',
      ],
      [
        'wud',
        '# watcher\nexport WUD_WATCHER_LOCAL_HOST=a\nDD_WATCHER_LOCAL_HOST=b\n',
        'DD_WATCHER_LOCAL_HOST',
      ],
    ])('refuses a duplicate key in a %s .env file', (source, input, key) => {
      expect(() => migrateLegacyConfigContent(input, source as 'trigger' | 'wud')).toThrow(
        new RegExp(`duplicate ${key}`),
      );
    });

    test('distinct .env keys still migrate', () => {
      expect(wud('WUD_WATCHER_LOCAL_HOST=a\nDD_WATCHER_LOCAL_PORT=b\n').content).toBe(
        'DD_WATCHER_LOCAL_HOST=a\nDD_WATCHER_LOCAL_PORT=b\n',
      );
    });
  });

  describe('quoted CLI values', () => {
    test.each([
      [
        'docker run --label wud.trigger.exclude="docker.up, slack.n" img\n',
        'docker run --label dd.action.exclude="docker.up" --label dd.notification.exclude="slack.n" img\n',
      ],
      [
        "docker run --label wud.trigger.exclude='docker.up, slack.n' img\n",
        "docker run --label dd.action.exclude='docker.up' --label dd.notification.exclude='slack.n' img\n",
      ],
      [
        'docker run --label "wud.trigger.exclude=docker.up, slack.n" img\n',
        'docker run --label "dd.action.exclude=docker.up" --label "dd.notification.exclude=slack.n" img\n',
      ],
      [
        'docker run --label wud.trigger.exclude=docker.up,slack.n img\n',
        'docker run --label dd.action.exclude=docker.up --label dd.notification.exclude=slack.n img\n',
      ],
    ])('keeps every entry: %j', (input, expected) => {
      expect(wud(input).content).toBe(expected);
    });

    test.each([
      'docker run --label wud.trigger.exclude="docker.up, slack.n img\n',
      'docker run --label wud.trigger.exclude="docker.up"x img\n',
      'docker run --label wud.trigger.exclude="$' + '{TRIGGERS}" img\n',
    ])('an unreadable quoted value falls back to dd.action unchanged: %j', (input) => {
      const migrated = wud(input);
      expect(migrated.content).toBe(input.replace('wud.trigger.', 'dd.action.'));
      expect(migrated.hasUnclassifiedTriggerLabels).toBe(true);
    });
  });

  describe('multiline YAML values', () => {
    test('reads a plain scalar that continues on the next line', () => {
      expect(wud('labels:\n  wud.trigger.exclude: docker.up,\n    slack.n\n').content).toBe(
        'labels:\n  dd.action.exclude: docker.up\n  dd.notification.exclude: slack.n\n',
      );
    });

    test('reads a value that starts on the line after the key', () => {
      expect(
        wud('labels:\n  wud.trigger.include:\n    docker.up,\n    slack.n:minor\n  other: 1\n')
          .content,
      ).toBe(
        'labels:\n  dd.action.include: docker.up\n  dd.notification.include: slack.n:minor\n  other: 1\n',
      );
    });

    test('does not swallow a sibling key or a blank line', () => {
      expect(
        wud('labels:\n  wud.trigger.exclude: docker.up\n  wud.watch: true\n\nnext: 1\n').content,
      ).toBe('labels:\n  dd.action.exclude: docker.up\n  dd.watch: true\n\nnext: 1\n');
    });

    test('leaves a continuation that holds a comment unfolded', () => {
      const migrated = wud('labels:\n  wud.trigger.exclude: docker.up,\n    # note\n    slack.n\n');
      expect(migrated.content).toBe(
        'labels:\n  dd.action.exclude: docker.up\n    # note\n    slack.n\n',
      );
    });
  });

  describe('flow YAML', () => {
    test.each([
      [
        'labels: { wud.trigger.include: "slack.n:minor" }\n',
        'labels: { dd.notification.include: "slack.n:minor" }\n',
      ],
      [
        'labels: { wud.trigger.include: "docker.up, slack.n" }\n',
        'labels: { dd.action.include: "docker.up", dd.notification.include: "slack.n" }\n',
      ],
      [
        'labels: { wud.watch: true, wud.trigger.exclude: slack.n, wud.display.name: x }\n',
        'labels: { dd.watch: true, dd.notification.exclude: slack.n, dd.display.name: x }\n',
      ],
      [
        'labels: { "wud.trigger.exclude": "docker.up,slack.n" }\n',
        'labels: { "dd.action.exclude": "docker.up", "dd.notification.exclude": "slack.n" }\n',
      ],
      [
        'labels: { wud.trigger.include: docker.up, wud.trigger.exclude: slack.n }\n',
        'labels: { dd.action.include: docker.up, dd.notification.exclude: slack.n }\n',
      ],
    ])('classifies readable flow entries: %j', (input, expected) => {
      expect(wud(input).content).toBe(expected);
    });

    test.each([
      'labels: { wud.trigger.include: "$' + '{T}" }\n',
      'labels: { wud.trigger.include: "" }\n',
      'labels: { wud.trigger.include "slack.n" }\n',
    ])('an unreadable flow value falls back to dd.action: %j', (input) => {
      const migrated = wud(input);
      expect(migrated.content).toBe(input.replace('wud.trigger.', 'dd.action.'));
    });
  });

  describe('empty category include semantics', () => {
    test('an include naming one category writes only that label and asks for review', () => {
      const migrated = wud('labels:\n  wud.trigger.include: docker.up\n');
      expect(migrated.content).toBe('labels:\n  dd.action.include: docker.up\n');
      expect(migrated.requiresTriggerPolicyReview).toBe(true);
    });

    test('an exclude naming one category needs no review', () => {
      expect(wud('labels:\n  wud.trigger.exclude: docker.up\n').requiresTriggerPolicyReview).toBe(
        false,
      );
    });

    test('an include naming both categories needs no review', () => {
      expect(
        wud('labels:\n  wud.trigger.include: docker.up,slack.n\n').requiresTriggerPolicyReview,
      ).toBe(false);
    });

    test('the CLI warns that an omitted category keeps its default', () => {
      withTempDir((cwd) => {
        fs.writeFileSync(
          path.join(cwd, 'compose.yaml'),
          'labels:\n  - wud.trigger.include=docker.up\n',
        );
        const { io, err } = createIoCollector();
        expect(
          runConfigMigrateCommandIfRequested(
            ['config', 'migrate', '--source', 'wud', '--dry-run', '--file', 'compose.yaml'],
            { cwd, io },
          ),
        ).toBe(0);
        expect(err.join('\n')).toMatch(/compose\.yaml.*omitted category keeps its default/);
        expect(err.join('\n')).toContain('action triggers default to AUTO=oninclude');
        expect(err.join('\n')).toContain('notification triggers default to AUTO=true');
      });
    });
  });
});

describe('WUD action trigger without AUTO (WUD-AUTO-UNSET)', () => {
  const wud = (content: string) => migrateLegacyConfigContent(content, 'wud');

  test('writes AUTO=true for a .env action trigger that has no AUTO', () => {
    const migrated = wud('WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n');
    expect(migrated.content).toBe(
      'DD_ACTION_DOCKER_LOCAL_PRUNE=true\nDD_ACTION_DOCKER_LOCAL_AUTO=true\n',
    );
    expect(migrated.envReplacements).toBe(1);
    expect(migrated.preservedAutoNotes).toHaveLength(1);
    expect(migrated.preservedAutoNotes?.[0]).toContain('docker.local');
    expect(migrated.preservedAutoNotes?.[0]).toContain('AUTO=true');
  });

  test('ignores a WUD trigger variable that names no option', () => {
    const migrated = wud('WUD_TRIGGER_DOCKER_LOCAL=true\n');
    expect(migrated.content).not.toContain('_AUTO=true');
    expect(migrated.preservedAutoNotes ?? []).toEqual([]);
  });

  test.each(['docker', 'dockercompose', 'command'])('covers the %s action type', (type) => {
    const migrated = wud(`WUD_TRIGGER_${type.toUpperCase()}_X_PRUNE=true\n`);
    expect(migrated.content).toContain(`DD_ACTION_${type.toUpperCase()}_X_AUTO=true\n`);
  });

  test.each([
    ['WUD_TRIGGER_DOCKER_LOCAL_AUTO=false\n', 'DD_ACTION_DOCKER_LOCAL_AUTO=false\n'],
    ['WUD_TRIGGER_DOCKER_LOCAL_AUTO=oninclude\n', 'DD_ACTION_DOCKER_LOCAL_AUTO=oninclude\n'],
  ])('keeps an explicit AUTO untouched: %j', (input, expected) => {
    const migrated = wud(input);
    expect(migrated.content).toBe(expected);
    expect(migrated.preservedAutoNotes ?? []).toEqual([]);
  });

  test('does not add AUTO to notification triggers', () => {
    const migrated = wud('WUD_TRIGGER_SLACK_N_URL=u\n');
    expect(migrated.content).toBe('DD_NOTIFICATION_SLACK_N_URL=u\n');
    expect(migrated.preservedAutoNotes ?? []).toEqual([]);
  });

  test('handles each trigger separately and only adds the missing AUTO', () => {
    const migrated = wud(
      'WUD_TRIGGER_DOCKER_A_PRUNE=true\nWUD_TRIGGER_DOCKER_B_AUTO=false\nWUD_TRIGGER_DOCKER_A_THRESHOLD=minor\n',
    );
    expect(migrated.content).toBe(
      'DD_ACTION_DOCKER_A_PRUNE=true\nDD_ACTION_DOCKER_B_AUTO=false\nDD_ACTION_DOCKER_A_THRESHOLD=minor\nDD_ACTION_DOCKER_A_AUTO=true\n',
    );
    expect(migrated.content).toContain('DD_ACTION_DOCKER_B_AUTO=false');
    expect(migrated.content.match(/DD_ACTION_DOCKER_A_AUTO=true/g)).toHaveLength(1);
    expect(migrated.content.match(/DD_ACTION_DOCKER_B_AUTO/g)).toHaveLength(1);
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });

  test('compose list env gets a matching list line', () => {
    const migrated = wud(
      [
        'services:',
        '  drydock:',
        '    environment:',
        '      - WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true',
        '',
      ].join('\n'),
    );
    expect(migrated.content).toBe(
      [
        'services:',
        '  drydock:',
        '    environment:',
        '      - DD_ACTION_DOCKER_LOCAL_PRUNE=true',
        '      - DD_ACTION_DOCKER_LOCAL_AUTO=true',
        '',
      ].join('\n'),
    );
  });

  test('compose map env keeps the key and value quoting', () => {
    const migrated = wud(
      ['environment:', '  "WUD_TRIGGER_DOCKER_LOCAL_PRUNE": "true"', ''].join('\n'),
    );
    expect(migrated.content).toBe(
      [
        'environment:',
        '  "DD_ACTION_DOCKER_LOCAL_PRUNE": "true"',
        '  "DD_ACTION_DOCKER_LOCAL_AUTO": "true"',
        '',
      ].join('\n'),
    );
    expect(parseDocument(migrated.content).errors).toHaveLength(0);
  });

  test('quoted list item keeps its closing quote', () => {
    const migrated = wud('environment:\n  - "WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true"\n');
    expect(migrated.content).toBe(
      'environment:\n  - "DD_ACTION_DOCKER_LOCAL_PRUNE=true"\n  - "DD_ACTION_DOCKER_LOCAL_AUTO=true"\n',
    );
  });

  test('anchored environment: AUTO lands in the anchor, a service override keeps its own AUTO', () => {
    const input = [
      'x-env: &base',
      '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
      'services:',
      '  a:',
      '    environment:',
      '      <<: *base',
      '  b:',
      '    environment:',
      '      <<: *base',
      '      WUD_TRIGGER_DOCKER_LOCAL_AUTO: false',
      '',
    ].join('\n');
    const migrated = wud(input);
    const doc = parseDocument(migrated.content, { merge: true }).toJS();
    expect(doc.services.a.environment.DD_ACTION_DOCKER_LOCAL_AUTO).toBe(true);
    expect(doc.services.b.environment.DD_ACTION_DOCKER_LOCAL_AUTO).toBe(false);
    expect(migrated.content).not.toContain('WUD_');
  });

  test('the same trigger in two services gets AUTO in each when neither sets it', () => {
    const migrated = wud(
      [
        'services:',
        '  a:',
        '    environment:',
        '      - WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true',
        '  b:',
        '    environment:',
        '      - WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true',
        '',
      ].join('\n'),
    );
    expect(migrated.content.match(/DD_ACTION_DOCKER_LOCAL_AUTO=true/g)).toHaveLength(2);
  });

  test('auto source also preserves the AUTO default and keeps CRLF endings', () => {
    const migrated = migrateLegacyConfigContent('WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\r\n', 'auto');
    expect(migrated.content).toBe(
      'DD_ACTION_DOCKER_LOCAL_PRUNE=true\r\nDD_ACTION_DOCKER_LOCAL_AUTO=true\r\n',
    );
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });

  describe('value extent and quoting', () => {
    const env = (lines: string[]) => ['environment:', ...lines, ''].join('\n');

    test('inserts AUTO after a block scalar, not inside it', () => {
      const migrated = wud(
        env([
          '  WUD_TRIGGER_COMMAND_RUN_CMD: |',
          '    echo hello',
          '    echo again',
          '  WUD_TRIGGER_COMMAND_RUN_SHELL: sh',
        ]),
      );
      expect(migrated.content).toBe(
        env([
          '  DD_ACTION_COMMAND_RUN_CMD: |',
          '    echo hello',
          '    echo again',
          '  DD_ACTION_COMMAND_RUN_SHELL: sh',
          '  DD_ACTION_COMMAND_RUN_AUTO: true',
        ]),
      );
      const doc = parseDocument(migrated.content).toJS();
      expect(doc.environment.DD_ACTION_COMMAND_RUN_CMD).toBe('echo hello\necho again\n');
      expect(doc.environment.DD_ACTION_COMMAND_RUN_AUTO).toBe(true);
    });

    test.each([
      ['|', false],
      ['>', false],
      ['|-', false],
      ['>+', true],
      ['|2-', false],
    ])('keeps a %s block intact and puts AUTO after it', (header, keepsBlank) => {
      const migrated = wud(
        env([`  WUD_TRIGGER_COMMAND_RUN_CMD: ${header}`, '      echo hello', '', '  OTHER: 1']),
      );
      const auto = '  DD_ACTION_COMMAND_RUN_AUTO: true';
      const body = [`  DD_ACTION_COMMAND_RUN_CMD: ${header}`, '      echo hello'];
      // Keep chomping makes the trailing blank line part of the value.
      const tail = keepsBlank ? ['', auto] : [auto, ''];
      expect(migrated.content).toBe(env([...body, ...tail, '  OTHER: 1']));
      const doc = parseDocument(migrated.content).toJS();
      expect(doc.environment.DD_ACTION_COMMAND_RUN_AUTO).toBe(true);
      expect(doc.environment.OTHER).toBe(1);
    });

    test('a block scalar at the end of the file with no trailing newline', () => {
      const migrated = wud('environment:\n  WUD_TRIGGER_COMMAND_RUN_CMD: |\n    echo hello');
      expect(migrated.content).toBe(
        'environment:\n  DD_ACTION_COMMAND_RUN_CMD: |\n    echo hello\n  DD_ACTION_COMMAND_RUN_AUTO: true',
      );
    });

    test('block scalar text that looks like a trigger variable is not a trigger', () => {
      const migrated = wud(
        env([
          '  NOTE: |',
          '    WUD_TRIGGER_DOCKER_FAKE_PRUNE: true',
          '  WUD_TRIGGER_DOCKER_REAL_PRUNE: true',
        ]),
      );
      expect(migrated.preservedAutoNotes).toHaveLength(1);
      expect(migrated.preservedAutoNotes?.[0]).toContain('docker.real');
      expect(migrated.content.match(/_AUTO: true/g)).toHaveLength(1);
    });

    test.each([
      ['multi-line double-quoted', ['  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: "a', '    b"'], '"true"'],
      ['multi-line plain', ['  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: a', '    b'], 'true'],
      ['multi-line flow sequence', ['  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: [a,', '    b]'], 'true'],
    ])('inserts after a %s value', (_name, valueLines, auto) => {
      const migrated = wud(env([...valueLines, '  OTHER: 1']));
      const lines = migrated.content.split('\n');
      expect(lines[valueLines.length + 1]).toBe(`  DD_ACTION_DOCKER_LOCAL_AUTO: ${auto}`);
      expect(lines[valueLines.length + 2]).toBe('  OTHER: 1');
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
    });

    test('a flow map on one line keeps its entries and AUTO follows it', () => {
      const migrated = wud(env(['  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: {a: 1, b: 2}']));
      expect(migrated.content).toBe(
        env([
          '  DD_ACTION_DOCKER_LOCAL_PRUNE: {a: 1, b: 2}',
          '  DD_ACTION_DOCKER_LOCAL_AUTO: true',
        ]),
      );
    });

    test('a block value that is itself a map still gets AUTO after it', () => {
      const migrated = wud(env(['  WUD_TRIGGER_DOCKER_LOCAL_PRUNE:', '    nested: 1']));
      expect(migrated.content).toBe(
        env([
          '  DD_ACTION_DOCKER_LOCAL_PRUNE:',
          '    nested: 1',
          '  DD_ACTION_DOCKER_LOCAL_AUTO: true',
        ]),
      );
    });

    test('an empty map value gets a spaced AUTO value', () => {
      const migrated = wud(env(['  WUD_TRIGGER_DOCKER_LOCAL_PRUNE:']));
      expect(migrated.content).toBe(
        env(['  DD_ACTION_DOCKER_LOCAL_PRUNE:', '  DD_ACTION_DOCKER_LOCAL_AUTO: true']),
      );
    });

    test('a block scalar keeps CRLF endings', () => {
      const migrated = wud(
        'environment:\r\n  WUD_TRIGGER_COMMAND_RUN_CMD: |\r\n    echo hello\r\nOTHER: 1\r\n',
      );
      expect(migrated.content).toBe(
        'environment:\r\n  DD_ACTION_COMMAND_RUN_CMD: |\r\n    echo hello\r\n  DD_ACTION_COMMAND_RUN_AUTO: true\r\nOTHER: 1\r\n',
      );
    });

    test('an inner quote in a plain value does not leak into AUTO', () => {
      const migrated = wud(env(['  WUD_TRIGGER_COMMAND_RUN_CMD: echo "hello"']));
      expect(migrated.content).toBe(
        env(['  DD_ACTION_COMMAND_RUN_CMD: echo "hello"', '  DD_ACTION_COMMAND_RUN_AUTO: true']),
      );
    });

    test('a trailing quote in a plain value does not leak into AUTO', () => {
      const migrated = wud(env(['  WUD_TRIGGER_COMMAND_RUN_CMD: say it"']));
      expect(migrated.content).toContain('  DD_ACTION_COMMAND_RUN_AUTO: true\n');
    });

    test.each([
      ['"', '"echo hello"'],
      ["'", "'echo hello'"],
    ])('mirrors the %s quotes that enclose a whole map value', (quote, value) => {
      const migrated = wud(env([`  WUD_TRIGGER_COMMAND_RUN_CMD: ${value}`]));
      expect(migrated.content).toBe(
        env([
          `  DD_ACTION_COMMAND_RUN_CMD: ${value}`,
          `  DD_ACTION_COMMAND_RUN_AUTO: ${quote}true${quote}`,
        ]),
      );
    });

    test('a list item with an inner quote gets a bare AUTO item', () => {
      const migrated = wud(env(['  - WUD_TRIGGER_COMMAND_RUN_CMD=echo "hello"']));
      expect(migrated.content).toBe(
        env(['  - DD_ACTION_COMMAND_RUN_CMD=echo "hello"', '  - DD_ACTION_COMMAND_RUN_AUTO=true']),
      );
    });

    test.each(['"', "'"])('a list item wrapped in %s quotes gets a wrapped AUTO item', (quote) => {
      const migrated = wud(env([`  - ${quote}WUD_TRIGGER_COMMAND_RUN_CMD=echo hi${quote}`]));
      expect(migrated.content).toBe(
        env([
          `  - ${quote}DD_ACTION_COMMAND_RUN_CMD=echo hi${quote}`,
          `  - ${quote}DD_ACTION_COMMAND_RUN_AUTO=true${quote}`,
        ]),
      );
    });

    test('a multi-line quoted list item gets AUTO after its closing quote', () => {
      const migrated = wud(env(['  - "WUD_TRIGGER_COMMAND_RUN_CMD=echo', '    hi"', '  - X=1']));
      expect(migrated.content).toBe(
        env([
          '  - "DD_ACTION_COMMAND_RUN_CMD=echo',
          '    hi"',
          '  - "DD_ACTION_COMMAND_RUN_AUTO=true"',
          '  - X=1',
        ]),
      );
    });

    test('a .env value with quotes gets a bare AUTO', () => {
      const migrated = wud(
        'WUD_TRIGGER_COMMAND_RUN_CMD="echo hi"\nexport WUD_TRIGGER_COMMAND_X_CMD=a"b\n',
      );
      expect(migrated.content).toBe(
        'DD_ACTION_COMMAND_RUN_CMD="echo hi"\nDD_ACTION_COMMAND_RUN_AUTO=true\nexport DD_ACTION_COMMAND_X_CMD=a"b\nexport DD_ACTION_COMMAND_X_AUTO=true\n',
      );
    });
  });

  describe('AUTO inherited through merge keys', () => {
    test('an AUTO merged in from an anchor is the effective AUTO', () => {
      const migrated = wud(
        [
          'x-base: &base',
          '  WUD_TRIGGER_DOCKER_LOCAL_AUTO: false',
          'services:',
          '  a:',
          '    environment:',
          '      <<: *base',
          '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          '',
        ].join('\n'),
      );
      expect(migrated.content).toBe(
        [
          'x-base: &base',
          '  DD_ACTION_DOCKER_LOCAL_AUTO: false',
          'services:',
          '  a:',
          '    environment:',
          '      <<: *base',
          '      DD_ACTION_DOCKER_LOCAL_PRUNE: true',
          '',
        ].join('\n'),
      );
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
    });

    test('an AUTO in any source of a merge list is the effective AUTO', () => {
      const migrated = wud(
        [
          'x-a: &a',
          '  OTHER: 1',
          'x-b: &b',
          '  WUD_TRIGGER_DOCKER_LOCAL_AUTO: false',
          'services:',
          '  s:',
          '    environment:',
          '      <<: [*a, *b]',
          '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          '',
        ].join('\n'),
      );
      const doc = parseDocument(migrated.content, { merge: true }).toJS();
      expect(doc.services.s.environment.DD_ACTION_DOCKER_LOCAL_AUTO).toBe(false);
      expect(migrated.content.match(/DD_ACTION_DOCKER_LOCAL_AUTO/g)).toHaveLength(1);
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
    });

    test('an anchor that gets AUTO spares the services that merge it', () => {
      const migrated = wud(
        [
          'x-base: &base',
          '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          'services:',
          '  a:',
          '    environment:',
          '      <<: *base',
          '      WUD_TRIGGER_DOCKER_LOCAL_THRESHOLD: minor',
          '',
        ].join('\n'),
      );
      expect(migrated.content.match(/DD_ACTION_DOCKER_LOCAL_AUTO: true/g)).toHaveLength(1);
      expect(migrated.content).toBe(
        [
          'x-base: &base',
          '  DD_ACTION_DOCKER_LOCAL_PRUNE: true',
          '  DD_ACTION_DOCKER_LOCAL_AUTO: true',
          'services:',
          '  a:',
          '    environment:',
          '      <<: *base',
          '      DD_ACTION_DOCKER_LOCAL_THRESHOLD: minor',
          '',
        ].join('\n'),
      );
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });

    test('an AUTO two merges away is still inherited', () => {
      const migrated = wud(
        [
          'x-root: &root',
          '  WUD_TRIGGER_DOCKER_LOCAL_AUTO: false',
          'x-mid: &mid',
          '  <<: *root',
          '  OTHER: 1',
          'services:',
          '  a:',
          '    environment:',
          '      <<: *mid',
          '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          '',
        ].join('\n'),
      );
      expect(migrated.content.match(/_AUTO/g)).toHaveLength(1);
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
    });

    test('a merged AUTO for another trigger does not count', () => {
      const migrated = wud(
        [
          'x-base: &base',
          '  WUD_TRIGGER_DOCKER_OTHER_AUTO: false',
          'services:',
          '  a:',
          '    environment:',
          '      <<: *base',
          '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          '',
        ].join('\n'),
      );
      expect(migrated.content).toContain('DD_ACTION_DOCKER_LOCAL_AUTO: true');
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });

    test('a map that merges itself does not loop', () => {
      const migrated = wud(
        ['x-env: &self', '  <<: *self', '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true', ''].join('\n'),
      );
      expect(migrated.content).toContain('  DD_ACTION_DOCKER_LOCAL_AUTO: true\n');
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });
  });

  describe('flow maps', () => {
    test('an AUTO written inside a multi-line flow map anchor is the effective AUTO', () => {
      const input = [
        'x-base: &base {',
        "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false',",
        '  OTHER: 1',
        '}',
        'services:',
        '  s:',
        '    environment:',
        '      <<: *base',
        '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        '',
      ].join('\n');
      const migrated = wud(input);
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
      expect(migrated.content).toBe(input.replaceAll('WUD_TRIGGER_', 'DD_ACTION_'));
      const doc = parseDocument(migrated.content, { merge: true }).toJS();
      expect(doc.services.s.environment.DD_ACTION_DOCKER_LOCAL_AUTO).toBe('false');
    });

    test('a multi-line flow map without AUTO gets a comma-separated AUTO entry', () => {
      const migrated = wud(
        ['environment: {', '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true,', '  OTHER: 1', '}', ''].join(
          '\n',
        ),
      );
      expect(migrated.content).toBe(
        [
          'environment: {',
          '  DD_ACTION_DOCKER_LOCAL_AUTO: true,',
          '  DD_ACTION_DOCKER_LOCAL_PRUNE: true,',
          '  OTHER: 1',
          '}',
          '',
        ].join('\n'),
      );
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
      const doc = parseDocument(migrated.content).toJS();
      expect(doc.environment).toEqual({
        DD_ACTION_DOCKER_LOCAL_AUTO: true,
        DD_ACTION_DOCKER_LOCAL_PRUNE: true,
        OTHER: 1,
      });
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });

    test('a multi-line flow sequence of env items gets a comma-separated AUTO item', () => {
      const migrated = wud(
        ['environment: [', '  "WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true",', '  "OTHER=1"', ']', ''].join(
          '\n',
        ),
      );
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
      expect(parseDocument(migrated.content).toJS().environment).toEqual([
        'DD_ACTION_DOCKER_LOCAL_AUTO=true',
        'DD_ACTION_DOCKER_LOCAL_PRUNE=true',
        'OTHER=1',
      ]);
    });

    test('scalar continuation text inside a flow map is still not a trigger', () => {
      const migrated = wud(
        [
          'environment: {',
          '  NOTE: "a',
          '    WUD_TRIGGER_DOCKER_FAKE_PRUNE: true",',
          '  WUD_TRIGGER_DOCKER_REAL_PRUNE: true',
          '}',
          '',
        ].join('\n'),
      );
      expect(migrated.preservedAutoNotes).toHaveLength(1);
      expect(migrated.preservedAutoNotes?.[0]).toContain('docker.real');
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
    });
  });

  describe('.env files are read with dotenv rules', () => {
    test('a multi-line quoted assignment below a trigger does not move the AUTO line', () => {
      const migrated = wud("WUD_TRIGGER_COMMAND_RUN_CMD=echo hello\nOTHER='a: b\nc'\n");
      expect(migrated.content).toBe(
        "DD_ACTION_COMMAND_RUN_CMD=echo hello\nDD_ACTION_COMMAND_RUN_AUTO=true\nOTHER='a: b\nc'\n",
      );
    });

    test.each(['"', "'", '`'])(
      'AUTO follows the closing line of a trigger value quoted with %s',
      (quote) => {
        const migrated = wud(
          `# comment\n\nexport WUD_TRIGGER_COMMAND_RUN_CMD=${quote}echo a\necho b${quote} # note\nOTHER=1\n`,
        );
        expect(migrated.content).toBe(
          `# comment\n\nexport DD_ACTION_COMMAND_RUN_CMD=${quote}echo a\necho b${quote} # note\nexport DD_ACTION_COMMAND_RUN_AUTO=true\nOTHER=1\n`,
        );
      },
    );

    test('trigger text inside a multi-line quoted value is not a trigger', () => {
      const migrated = wud(
        'NOTE="a\nWUD_TRIGGER_DOCKER_FAKE_PRUNE=true"\nWUD_TRIGGER_DOCKER_REAL_PRUNE=true\n',
      );
      expect(migrated.preservedAutoNotes).toHaveLength(1);
      expect(migrated.preservedAutoNotes?.[0]).toContain('docker.real');
      expect(migrated.content.match(/_AUTO=true/g)).toHaveLength(1);
      expect(migrated.content).toMatch(
        /DD_ACTION_DOCKER_REAL_PRUNE=true\nDD_ACTION_DOCKER_REAL_AUTO=true\n$/,
      );
    });

    test('an unterminated quote ends at its own line', () => {
      const migrated = wud('WUD_TRIGGER_COMMAND_RUN_CMD="echo\nOTHER=1\n');
      expect(migrated.content).toBe(
        'DD_ACTION_COMMAND_RUN_CMD="echo\nDD_ACTION_COMMAND_RUN_AUTO=true\nOTHER=1\n',
      );
    });

    test('CRLF line endings are kept', () => {
      const migrated = wud("WUD_TRIGGER_COMMAND_RUN_CMD='a\r\nb'\r\nOTHER=1\r\n");
      expect(migrated.content).toBe(
        "DD_ACTION_COMMAND_RUN_CMD='a\r\nb'\r\nDD_ACTION_COMMAND_RUN_AUTO=true\r\nOTHER=1\r\n",
      );
    });
  });

  describe('ordered merge sources', () => {
    const effectiveAuto = (content: string, service: string, key: string) =>
      parseDocument(content, { merge: true }).toJS().services[service].environment[key];
    const compose = [
      'x-a: &a',
      '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
      'x-b: &b',
      "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
      'services:',
      '  s:',
      '    environment:',
      '      <<: [*a, *b]',
      '  t:',
      '    environment:',
      '      <<: *a',
      '  u:',
      '    environment:',
      '      <<: *a',
      '      WUD_TRIGGER_DOCKER_LOCAL_THRESHOLD: minor',
      '  v:',
      '    environment:',
      '      <<: [*a, *b]',
      '      WUD_TRIGGER_DOCKER_LOCAL_THRESHOLD: minor',
      '',
    ].join('\n');

    test('an earlier source without AUTO does not shadow a later source that has one', () => {
      const migrated = wud(compose);
      const key = 'DD_ACTION_DOCKER_LOCAL_AUTO';
      // The original configuration is the baseline for what each service resolves to.
      expect(effectiveAuto(compose, 's', 'WUD_TRIGGER_DOCKER_LOCAL_AUTO')).toBe('false');
      expect(effectiveAuto(migrated.content, 's', key)).toBe('false');
      expect(effectiveAuto(migrated.content, 'v', key)).toBe('false');
      // The services that had no AUTO anywhere get one of their own.
      expect(effectiveAuto(migrated.content, 't', key)).toBe(true);
      expect(effectiveAuto(migrated.content, 'u', key)).toBe(true);
      expect(migrated.preservedAutoNotes).toHaveLength(2);
    });

    test('the AUTO goes in the consuming scopes, not in the shared anchor', () => {
      const migrated = wud(compose);
      expect(migrated.content).toBe(
        [
          'x-a: &a',
          '  DD_ACTION_DOCKER_LOCAL_PRUNE: true',
          'x-b: &b',
          "  DD_ACTION_DOCKER_LOCAL_AUTO: 'false'",
          'services:',
          '  s:',
          '    environment:',
          '      <<: [*a, *b]',
          '  t:',
          '    environment:',
          '      <<: *a',
          '      DD_ACTION_DOCKER_LOCAL_AUTO: true',
          '  u:',
          '    environment:',
          '      <<: *a',
          '      DD_ACTION_DOCKER_LOCAL_THRESHOLD: minor',
          '      DD_ACTION_DOCKER_LOCAL_AUTO: true',
          '  v:',
          '    environment:',
          '      <<: [*a, *b]',
          '      DD_ACTION_DOCKER_LOCAL_THRESHOLD: minor',
          '',
        ].join('\n'),
      );
    });

    test('the anchor still gets the AUTO when every consumer can share it', () => {
      const migrated = wud(
        [
          'x-a: &a',
          '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          'services:',
          '  s:',
          '    environment:',
          '      <<: *a',
          '  t:',
          '    environment:',
          '      <<: *a',
          '',
        ].join('\n'),
      );
      expect(migrated.content.match(/_AUTO: true/g)).toHaveLength(1);
      expect(effectiveAuto(migrated.content, 's', 'DD_ACTION_DOCKER_LOCAL_AUTO')).toBe(true);
      expect(effectiveAuto(migrated.content, 't', 'DD_ACTION_DOCKER_LOCAL_AUTO')).toBe(true);
    });

    test('a consumer merging a middle map picks the anchor chain apart as needed', () => {
      const migrated = wud(
        [
          'x-a: &a',
          '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          'x-b: &b',
          "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
          'x-mid: &mid',
          '  <<: *a',
          '  OTHER: 1',
          'services:',
          '  s:',
          '    environment:',
          '      <<: [*mid, *b]',
          '  t:',
          '    environment:',
          '      <<: *mid',
          '',
        ].join('\n'),
      );
      const key = 'DD_ACTION_DOCKER_LOCAL_AUTO';
      expect(effectiveAuto(migrated.content, 's', key)).toBe('false');
      expect(effectiveAuto(migrated.content, 't', key)).toBe(true);
    });

    test('a merge-only consumer in a CRLF file gets a CRLF AUTO line', () => {
      const migrated = wud(
        [
          'x-a: &a',
          '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          'x-b: &b',
          "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
          'services:',
          '  s:',
          '    environment:',
          '      <<: [*a, *b]',
          '  t:',
          '    environment:',
          '      <<: *a',
          '',
        ].join('\r\n'),
      );
      expect(migrated.content).toContain(
        '      <<: *a\r\n      DD_ACTION_DOCKER_LOCAL_AUTO: true\r\n',
      );
      expect(effectiveAuto(migrated.content, 't', 'DD_ACTION_DOCKER_LOCAL_AUTO')).toBe(true);
    });

    test('a consumer written as an inline flow map gets its AUTO inside the braces', () => {
      const input = [
        'x-a: &a',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        'x-b: &b',
        "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
        'services:',
        '  s:',
        '    environment:',
        '      <<: [*a, *b]',
        '  t:',
        '    environment: { <<: *a }',
        '',
      ].join('\n');
      const migrated = wud(input);
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
      expect(migrated.preservedAutoNotes).toHaveLength(1);
      expect(migrated.content).toContain(
        '    environment: { <<: *a, DD_ACTION_DOCKER_LOCAL_AUTO: true }\n',
      );
      expect(effectiveAuto(migrated.content, 's', 'DD_ACTION_DOCKER_LOCAL_AUTO')).toBe('false');
      expect(effectiveAuto(migrated.content, 't', 'DD_ACTION_DOCKER_LOCAL_AUTO')).toBe(true);
      expect(migrated.envReplacements).toBe(2);
    });

    test('a consumer that is a list item map is left alone when no line can hold the AUTO', () => {
      const input = [
        'x-a: &a',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        'x-b: &b',
        "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
        'services:',
        '  s:',
        '    environment:',
        '      <<: [*a, *b]',
        '  t:',
        '    environment:',
        '      - <<: *a',
        '',
      ].join('\n');
      const migrated = wud(input);
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
      expect(migrated.content).toBe(input.replaceAll('WUD_TRIGGER_', 'DD_ACTION_'));
      expect(effectiveAuto(migrated.content, 's', 'DD_ACTION_DOCKER_LOCAL_AUTO')).toBe('false');
    });
  });

  describe('keep-chomped block scalar at the end of the file', () => {
    test.each(['|+', '>+'])(
      'a %s value whose last line is only spaces keeps its parsed value',
      (header) => {
        const input = `environment:\n  WUD_TRIGGER_COMMAND_RUN_CMD: ${header}\n    echo hello\n    `;
        const before = parseDocument(input).toJS().environment.WUD_TRIGGER_COMMAND_RUN_CMD;
        const migrated = wud(input);
        const after = parseDocument(migrated.content).toJS().environment;
        expect(parseDocument(migrated.content).errors).toHaveLength(0);
        expect(after.DD_ACTION_COMMAND_RUN_CMD).toBe(before);
        expect(after.DD_ACTION_COMMAND_RUN_AUTO).toBe(true);
        expect(migrated.preservedAutoNotes).toHaveLength(1);
      },
    );

    test('a keep-chomped value ending in a real blank line still gets AUTO after it', () => {
      const input = 'environment:\n  WUD_TRIGGER_COMMAND_RUN_CMD: |+\n    echo hello\n\n';
      const before = parseDocument(input).toJS().environment.WUD_TRIGGER_COMMAND_RUN_CMD;
      const after = parseDocument(wud(input).content).toJS().environment;
      expect(after.DD_ACTION_COMMAND_RUN_CMD).toBe(before);
      expect(after.DD_ACTION_COMMAND_RUN_AUTO).toBe(true);
    });
  });

  test('a self-merging map and the service that merges it share one AUTO', () => {
    const migrated = wud(
      [
        'x-env: &self',
        '  <<: *self',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        'services:',
        '  s:',
        '    environment:',
        '      <<: *self',
        '',
      ].join('\n'),
    );
    expect(migrated.content.match(/_AUTO: true/g)).toHaveLength(1);
    expect(migrated.preservedAutoNotes).toHaveLength(1);
  });

  test('the migrate command prints the note and writes the AUTO line', () => {
    withTempDir((cwd) => {
      const file = path.join(cwd, '.env');
      fs.writeFileSync(file, 'WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n');
      const { io, out } = createIoCollector();
      const result = runConfigMigrateCommandIfRequested(
        ['config', 'migrate', '--source', 'wud', '--file', '.env'],
        { cwd, io },
      );
      expect(result).toBe(0);
      expect(fs.readFileSync(file, 'utf8')).toContain('DD_ACTION_DOCKER_LOCAL_AUTO=true');
      expect(out.join('\n')).toContain('docker.local');
    });
  });
});

describe('WUD AUTO edge cases (WUD-AUTO-EDGES-2)', () => {
  const wud = (content: string, format?: 'yaml' | 'dotenv') =>
    migrateLegacyConfigContent(content, 'wud', format);
  const effective = (content: string) => parseDocument(content, { merge: true }).toJS();
  const key = 'DD_ACTION_DOCKER_LOCAL_AUTO';

  describe('an existing DD_ACTION AUTO supplies the AUTO', () => {
    test('in a multi-line flow map next to WUD keys', () => {
      const input = [
        'environment: {',
        "  DD_ACTION_DOCKER_LOCAL_AUTO: 'false',",
        '  DD_ACTION_DOCKER_LOCAL_THRESHOLD: minor,',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        '}',
        '',
      ].join('\n');
      const migrated = wud(input);
      expect(migrated.content).toBe(input.replace('WUD_TRIGGER_', 'DD_ACTION_'));
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
      expect(migrated.content.match(/DD_ACTION_DOCKER_LOCAL_AUTO/g)).toHaveLength(1);
    });

    test.each([
      [
        'a block map',
        'environment:\n  DD_ACTION_DOCKER_LOCAL_AUTO: false\n  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true\n',
      ],
      ['a dotenv file', 'DD_ACTION_DOCKER_LOCAL_AUTO=false\nWUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n'],
      [
        'a compose list',
        'environment:\n  - DD_ACTION_DOCKER_LOCAL_AUTO=false\n  - WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n',
      ],
    ])('in %s', (_name, input) => {
      const migrated = wud(input);
      expect(migrated.content).toBe(input.replace('WUD_TRIGGER_', 'DD_ACTION_'));
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
    });

    test('only for the trigger it names', () => {
      const migrated = wud(
        'environment:\n  DD_ACTION_DOCKER_OTHER_AUTO: false\n  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true\n',
      );
      expect(migrated.content).toBe(
        'environment:\n  DD_ACTION_DOCKER_OTHER_AUTO: false\n  DD_ACTION_DOCKER_LOCAL_PRUNE: true\n  DD_ACTION_DOCKER_LOCAL_AUTO: true\n',
      );
    });

    test('and a DD_ACTION key that is not AUTO is not a WUD trigger needing a default', () => {
      const input = 'DD_ACTION_DOCKER_LOCAL_PRUNE=true\n';
      const migrated = wud(input);
      expect(migrated.content).toBe(input);
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
    });
  });

  describe('a merge key with no usable value', () => {
    const migrateWithMeta = (meta: string) =>
      wud(
        [
          `x-meta: ${meta}`,
          'services:',
          '  s:',
          '    environment:',
          '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          '',
        ].join('\n'),
      );

    test.each(['{ "<<" }', '{ << }', '{ "<<": 1 }'])(
      'does not crash the CLI when the map is %s',
      (meta) => {
        const migrated = migrateWithMeta(meta);
        expect(migrated.content).toBe(
          [
            `x-meta: ${meta}`,
            'services:',
            '  s:',
            '    environment:',
            '      DD_ACTION_DOCKER_LOCAL_PRUNE: true',
            '      DD_ACTION_DOCKER_LOCAL_AUTO: true',
            '',
          ].join('\n'),
        );
        expect(migrated.preservedAutoNotes).toHaveLength(1);
      },
    );

    test('does not stop the migrate command from writing the file', () => {
      withTempDir((cwd) => {
        const file = path.join(cwd, 'compose.yml');
        fs.writeFileSync(
          file,
          'x-meta: { "<<" }\nservices:\n  s:\n    environment:\n      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true\n',
        );
        const { io, err } = createIoCollector();
        const result = runConfigMigrateCommandIfRequested(
          ['config', 'migrate', '--source', 'wud', '--file', 'compose.yml'],
          { cwd, io },
        );
        expect(err).toEqual([]);
        expect(result).toBe(0);
        expect(fs.readFileSync(file, 'utf8')).toContain('DD_ACTION_DOCKER_LOCAL_AUTO: true');
      });
    });
  });

  describe('the file format comes from what the CLI knows about the file', () => {
    const input = [
      'x-a=b: note',
      'services:',
      '  s:',
      '    environment:',
      '      WUD_TRIGGER_DOCKER_LOCAL_AUTO: false',
      '  t:',
      '    environment:',
      '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
      '',
    ].join('\n');
    const expected = [
      'x-a=b: note',
      'services:',
      '  s:',
      '    environment:',
      '      DD_ACTION_DOCKER_LOCAL_AUTO: false',
      '  t:',
      '    environment:',
      '      DD_ACTION_DOCKER_LOCAL_PRUNE: true',
      '      DD_ACTION_DOCKER_LOCAL_AUTO: true',
      '',
    ].join('\n');

    test('a YAML mapping with an assignment-shaped key is not a dotenv file', () => {
      expect(wud(input).content).toBe(expected);
    });

    test('an explicit yaml format keeps the services in separate scopes', () => {
      expect(wud(input, 'yaml').content).toBe(expected);
    });

    test('an explicit dotenv format reads the file as one scope of assignments', () => {
      const migrated = wud('NOTE=a\nWUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n', 'dotenv');
      expect(migrated.content).toBe(
        'NOTE=a\nDD_ACTION_DOCKER_LOCAL_PRUNE=true\nDD_ACTION_DOCKER_LOCAL_AUTO=true\n',
      );
    });

    test.each([
      ['compose.yml', input, expected],
      ['compose.YAML', input, expected],
      ['custom.conf', input, expected],
      [
        'prod.env',
        'NOTE=a\nWUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n',
        'NOTE=a\nDD_ACTION_DOCKER_LOCAL_PRUNE=true\nDD_ACTION_DOCKER_LOCAL_AUTO=true\n',
      ],
      [
        '.env.local',
        'NOTE=a\nWUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n',
        'NOTE=a\nDD_ACTION_DOCKER_LOCAL_PRUNE=true\nDD_ACTION_DOCKER_LOCAL_AUTO=true\n',
      ],
      [
        'secrets.envrc',
        'NOTE=a\nWUD_TRIGGER_DOCKER_LOCAL_PRUNE=true\n',
        'NOTE=a\nDD_ACTION_DOCKER_LOCAL_PRUNE=true\nDD_ACTION_DOCKER_LOCAL_AUTO=true\n',
      ],
    ])('the migrate command reads %s with the right scopes', (name, content, wanted) => {
      withTempDir((cwd) => {
        const file = path.join(cwd, name);
        fs.writeFileSync(file, content);
        const { io, err } = createIoCollector();
        const result = runConfigMigrateCommandIfRequested(
          ['config', 'migrate', '--source', 'wud', '--file', name],
          { cwd, io },
        );
        expect(err).toEqual([]);
        expect(result).toBe(0);
        expect(fs.readFileSync(file, 'utf8')).toBe(wanted);
      });
    });
  });

  describe('dotenv quoting', () => {
    test('an escaped backslash before the closing quote ends the value', () => {
      const migrated = wud(
        'NOTE="a\\\\"\nWUD_TRIGGER_DOCKER_REAL_PRUNE=true\nOTHER="y"\n',
        'dotenv',
      );
      expect(migrated.content).toBe(
        'NOTE="a\\\\"\nDD_ACTION_DOCKER_REAL_PRUNE=true\nDD_ACTION_DOCKER_REAL_AUTO=true\nOTHER="y"\n',
      );
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });

    test('an odd run of backslashes escapes the quote and the value goes on', () => {
      const migrated = wud(
        'NOTE="a\\\\\\"\nWUD_TRIGGER_DOCKER_FAKE_PRUNE=true"\nWUD_TRIGGER_DOCKER_REAL_PRUNE=true\n',
        'dotenv',
      );
      expect(migrated.preservedAutoNotes).toHaveLength(1);
      expect(migrated.preservedAutoNotes?.[0]).toContain('docker.real');
      expect(migrated.content.match(/_AUTO=true/g)).toHaveLength(1);
    });

    test('an escaped quote inside a multi-line value does not end it', () => {
      const migrated = wud(
        'NOTE="a \\"b\nWUD_TRIGGER_DOCKER_FAKE_PRUNE=true"\nWUD_TRIGGER_DOCKER_REAL_PRUNE=true\n',
        'dotenv',
      );
      expect(migrated.preservedAutoNotes).toHaveLength(1);
      expect(migrated.preservedAutoNotes?.[0]).toContain('docker.real');
      expect(migrated.content).toMatch(
        /DD_ACTION_DOCKER_REAL_PRUNE=true\nDD_ACTION_DOCKER_REAL_AUTO=true\n$/,
      );
    });
  });

  describe('ordering a deep merge graph', () => {
    test('shared merge paths are not walked once per path', () => {
      const layers = 22;
      const lines = [
        'x-l0a: &l0a',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        'x-l0b: &l0b',
        '  OTHER: 1',
      ];
      for (let layer = 1; layer <= layers; layer += 1) {
        for (const side of ['a', 'b']) {
          lines.push(
            `x-l${layer}${side}: &l${layer}${side}`,
            `  <<: [*l${layer - 1}a, *l${layer - 1}b]`,
            `  K${layer}${side}: 1`,
          );
        }
      }
      lines.push(
        'services:',
        '  s:',
        '    environment:',
        `      <<: [*l${layers}a, *l${layers}b]`,
        '',
      );
      const started = performance.now();
      const migrated = wud(lines.join('\n'));
      expect(performance.now() - started).toBeLessThan(1000);
      expect(migrated.content.match(/DD_ACTION_DOCKER_LOCAL_AUTO: true/g)).toHaveLength(1);
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });

    test('a source merged by two paths is looked at once when no trigger is in it', () => {
      const migrated = wud(
        [
          'x-base: &base',
          '  OTHER: 1',
          'x-m1: &m1',
          '  <<: *base',
          'x-m2: &m2',
          '  <<: *base',
          'services:',
          '  u:',
          '    environment:',
          '      <<: [*m1, *m2]',
          '  s:',
          '    environment:',
          '      WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
          '',
        ].join('\n'),
      );
      expect(migrated.content.match(/DD_ACTION_DOCKER_LOCAL_AUTO: true/g)).toHaveLength(1);
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });
  });

  describe('a service that supplies a merge and a policy of its own', () => {
    const compose = (consumer: string[]) =>
      [
        'x-a: &a',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        'x-b: &b',
        "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
        'services:',
        '  t:',
        '    environment: &t',
        '      <<: *a',
        '  s:',
        ...consumer,
        '',
      ].join('\n');

    test('gives the consumer a local copy of its AUTO and the service the true', () => {
      const input = compose(['    environment:', '      <<: [*t, *b]']);
      const migrated = wud(input);
      expect(migrated.content).toBe(
        [
          'x-a: &a',
          '  DD_ACTION_DOCKER_LOCAL_PRUNE: true',
          'x-b: &b',
          "  DD_ACTION_DOCKER_LOCAL_AUTO: 'false'",
          'services:',
          '  t:',
          '    environment: &t',
          '      <<: *a',
          '      DD_ACTION_DOCKER_LOCAL_AUTO: true',
          '  s:',
          '    environment:',
          '      <<: [*t, *b]',
          "      DD_ACTION_DOCKER_LOCAL_AUTO: 'false'",
          '',
        ].join('\n'),
      );
      expect(effective(input).services.s.environment.WUD_TRIGGER_DOCKER_LOCAL_AUTO).toBe('false');
      expect(effective(migrated.content).services.s.environment[key]).toBe('false');
      expect(effective(migrated.content).services.t.environment[key]).toBe(true);
      expect(migrated.preservedAutoNotes).toHaveLength(2);
      expect(migrated.preservedAutoNotes?.[0]).toContain('AUTO=true');
      expect(migrated.preservedAutoNotes?.[1]).toContain('AUTO=false');
      expect(migrated.envReplacements).toBe(2);
    });

    test('keeps the consumer policy when the consumer is a flow map', () => {
      const migrated = wud(compose(['    environment: { <<: [*t, *b] }']));
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
      expect(migrated.content).toContain(
        "    environment: { <<: [*t, *b], DD_ACTION_DOCKER_LOCAL_AUTO: 'false' }\n",
      );
      expect(effective(migrated.content).services.s.environment[key]).toBe('false');
      expect(effective(migrated.content).services.t.environment[key]).toBe(true);
      expect(migrated.envReplacements).toBe(2);
    });

    test.each([
      ['a block scalar', ['x-b: &b', '  WUD_TRIGGER_DOCKER_LOCAL_AUTO: |-', '    false']],
      [
        'a value that runs over two lines',
        ['x-b: &b', '  WUD_TRIGGER_DOCKER_LOCAL_AUTO: false', '    or not'],
      ],
    ])('leaves the service alone when the AUTO to keep is %s', (_name, autoLines) => {
      const input = compose(['    environment:', '      <<: [*t, *b]']).replace(
        "x-b: &b\n  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
        autoLines.join('\n'),
      );
      const migrated = wud(input);
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
      expect(migrated.content).toBe(input.replaceAll('WUD_TRIGGER_', 'DD_ACTION_'));
    });

    test('leaves the service alone when the consumer has no line for its copy', () => {
      const input = compose(['    environment:', '      - <<: [*t, *b]']);
      const migrated = wud(input);
      expect(migrated.preservedAutoNotes ?? []).toEqual([]);
      expect(migrated.content).toBe(input.replaceAll('WUD_TRIGGER_', 'DD_ACTION_'));
    });
  });

  describe('a merge-only environment written as a flow map', () => {
    const compose = (consumer: string[]) =>
      [
        'x-a: &a',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        'x-b: &b',
        "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
        'services:',
        '  s:',
        '    environment:',
        '      <<: [*a, *b]',
        '  t:',
        ...consumer,
        '',
      ].join('\n');

    test.each([
      [
        'on its own line with the brace below',
        ['    environment: {', '      <<: *a', '    }'],
        ['    environment: {', '      <<: *a, DD_ACTION_DOCKER_LOCAL_AUTO: true', '    }'],
      ],
      [
        'with the closing brace on the same line',
        ['    environment: {', '      <<: *a }'],
        ['    environment: {', '      <<: *a, DD_ACTION_DOCKER_LOCAL_AUTO: true }'],
      ],
      [
        'with another entry after it',
        ['    environment: { <<: *a, OTHER: 1 }'],
        ['    environment: { <<: *a, DD_ACTION_DOCKER_LOCAL_AUTO: true, OTHER: 1 }'],
      ],
    ])('gets a comma-separated AUTO entry %s', (_name, consumer, wanted) => {
      const migrated = wud(compose(consumer));
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
      expect(migrated.content).toBe(compose(wanted).replaceAll('WUD_TRIGGER_', 'DD_ACTION_'));
      expect(effective(migrated.content).services.s.environment[key]).toBe('false');
      expect(effective(migrated.content).services.t.environment[key]).toBe(true);
      expect(migrated.preservedAutoNotes).toHaveLength(1);
    });

    test('two triggers merged into one flow map both get an entry', () => {
      const input = [
        'x-a: &a',
        '  WUD_TRIGGER_DOCKER_LOCAL_PRUNE: true',
        '  WUD_TRIGGER_DOCKER_OTHER_PRUNE: true',
        'x-b: &b',
        "  WUD_TRIGGER_DOCKER_LOCAL_AUTO: 'false'",
        "  WUD_TRIGGER_DOCKER_OTHER_AUTO: 'false'",
        'services:',
        '  s:',
        '    environment:',
        '      <<: [*a, *b]',
        '  t:',
        '    environment: { <<: *a }',
        '',
      ].join('\n');
      const migrated = wud(input);
      expect(parseDocument(migrated.content).errors).toHaveLength(0);
      const env = effective(migrated.content).services.t.environment;
      expect(env.DD_ACTION_DOCKER_LOCAL_AUTO).toBe(true);
      expect(env.DD_ACTION_DOCKER_OTHER_AUTO).toBe(true);
      expect(migrated.preservedAutoNotes).toHaveLength(2);
      expect(migrated.envReplacements).toBe(4);
    });
  });
});
