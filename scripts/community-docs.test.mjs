import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

test('the contributor architecture describes the v1.8 SQLite store and legacy import', () => {
  const document = readFileSync('CONTRIBUTING.md', 'utf8');
  const section = document.split('## Architecture overview')[1]?.split('## Code style')[0];
  assert.ok(section, 'contributor architecture guidance must exist');
  assert.match(section, /Backend \(TypeScript, Express, SQLite\)/u);
  assert.match(section, /store\/\s+# SQLite persistence/u);
  assert.match(section, /v1\.8/u);
  assert.match(section, /`dd\.sqlite`/u);
  assert.match(section, /one-time import.*`dd\.json`/u);
  assert.doesNotMatch(section, /LokiJS in-memory database/u);
});

test('the documented pre-push sequence matches the configured hooks', () => {
  const config = parse(readFileSync('lefthook.yml', 'utf8'));
  const expected = Object.entries(config['pre-push'].commands)
    .map(([name, command]) => [command.priority, name])
    .sort((left, right) => left[0] - right[0]);
  const document = readFileSync('CONTRIBUTING.md', 'utf8');
  const section = document.split('### Pre-push checks')[1]?.split('### Coverage policy')[0];
  assert.ok(section, 'maintainer pre-push guidance must exist');
  const documented = section
    .split('\n')
    .filter((line) => /^\|\s*\d+\s*\|/u.test(line))
    .map((line) => {
      const cells = line.split('|').map((cell) => cell.trim());
      return [Number(cells[1]), cells[2].replaceAll('`', '')];
    });
  assert.deepEqual(documented, expected);
});

test('the zizmor documentation names the workflow glob and required installation', () => {
  const config = parse(readFileSync('lefthook.yml', 'utf8'));
  const document = readFileSync('CONTRIBUTING.md', 'utf8');
  const row = document.split('\n').find((line) => line.includes('| `zizmor` |'));
  assert.ok(row, 'zizmor needs a documented pre-push step');
  assert.ok(row.includes(config['pre-push'].commands.zizmor.glob));
  assert.match(row, /changes; installation required/u);
  assert.match(row, /\| Fail \|$/u);
  assert.doesNotMatch(row, /when available/u);
});

test('dependency label guidance states the supported host boundary', () => {
  const document = readFileSync('content/docs/current/configuration/watchers/index.mdx', 'utf8');
  const section = document.split('title="Dependency-ordered updates">')[1]?.split('</Callout>')[0];
  assert.ok(section, 'dependency ordering needs operator-facing guidance');
  assert.match(section, /same agent and watcher/u);
  assert.match(section, /cross-host.*not supported/iu);
});

test('the roadmap links the community requests v1.10 is building', () => {
  const section = readFileSync('README.md', 'utf8').split('id="roadmap"')[1]?.split('<h2')[0];
  const row = section?.split('\n').find((line) => line.startsWith('| **v1.10**'));
  assert.ok(
    row?.includes('In development'),
    'unfinished requests must not be described as shipped',
  );
  for (const number of [219, 1502, 1831]) {
    assert.ok(row.includes(`/discussions/${number}`), `missing discussion ${number}`);
  }
});

test('the current translation guide matches the UI-only Crowdin mapping', () => {
  const config = parse(readFileSync('crowdin.yml', 'utf8'));
  assert.deepEqual(
    config.files.map((file) => file.source),
    ['/ui/src/locales/en/**/*.json'],
  );
  const document = readFileSync('content/docs/current/guides/translations/index.mdx', 'utf8');
  assert.match(document, /ui\/src\/locales\/en\//u);
  assert.ok(document.includes('](https://crowdin.com/project/drydock)'));
  assert.doesNotMatch(
    document,
    /UI and README files through Crowdin|Crowdin watches both|README sections retain/u,
  );
});

test('the translation guide routes README contributions through the repository', () => {
  const document = readFileSync('content/docs/current/guides/translations/index.mdx', 'utf8');
  const section = document.split('## README translations')[1]?.split('\n## ')[0];
  assert.ok(section, 'README translations need a separate contribution route');
  assert.match(section, /README\.<locale>\.md/u);
  assert.match(section, /maintained in the repository/u);
  assert.match(section, /pull request/u);
});

test('the translation guide explains maintainer keys and the post-merge sync', () => {
  const workflow = parse(readFileSync('.github/workflows/i18n-crowdin.yml', 'utf8'));
  const syncStep = Object.values(workflow.jobs)
    .flatMap((job) => job.steps)
    .find((step) => step.uses?.startsWith('crowdin/github-action@'));
  assert.ok(syncStep, 'Crowdin sync action must exist');
  for (const setting of ['upload_sources', 'upload_translations', 'download_translations']) {
    assert.equal(syncStep.with[setting], true);
  }
  const document = readFileSync('content/docs/current/guides/translations/index.mdx', 'utf8');
  const section = document.split('## Maintainer feature changes')[1];
  assert.ok(section, 'maintainer feature keys need guidance distinct from translation-only work');
  assert.match(section, /every configured locale/u);
  assert.match(section, /highest.*dev\/vX\.Y/u);
  assert.match(section, /upload_translations/u);
  assert.match(section, /after.*merge/iu);
  assert.match(section, /not generated Crowdin output/u);
});

const readmes = readdirSync('.').filter((name) => /^README(\.[\w-]+)?\.md$/u.test(name));

test('the README integration counts match the names listed', () => {
  const integrations = readFileSync('README.md', 'utf8')
    .split('id="supported-integrations"')[1]
    .split('<h2')[0];
  for (const kind of ['registries', 'notification channels', 'update actions']) {
    const match = integrations.match(
      new RegExp(`\\*\\*\\[(\\d+) ${kind}\\][^\\n]*?:\\*\\* (.+)`, 'u'),
    );
    assert.ok(match, `${kind} must list its providers`);
    assert.equal(match[2].split(' · ').length, Number(match[1]), kind);
  }
});

test('every README has a contributing section that links the guide', () => {
  for (const path of readmes) {
    const content = readFileSync(path, 'utf8');
    const section = content.split('id="contributing">')[1]?.split('<h2')[0];
    assert.match(section ?? '', /\]\(CONTRIBUTING\.md\)/u, path);
  }
});
