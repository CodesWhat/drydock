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

test('the roadmap preserves unfinished community requests', () => {
  const document = readFileSync('README.md', 'utf8');
  const section = document.split('Open community requirements')[1]?.split('</details>')[0];
  assert.ok(section, 'unfinished requests must not be described as shipped');
  for (const number of [219, 558, 897, 1502, 1831]) {
    assert.ok(section.includes(`/discussions/${number}`), `missing discussion ${number}`);
  }
  assert.match(
    section,
    /discussions\/219.*experimental in v1\.10.*DD_UPDATE_CROSS_HOST_ORDERING=true/u,
  );
  assert.doesNotMatch(section, /discussions\/219\)\) are not implemented/u);
  assert.match(
    section,
    /discussions\/1502.*Implemented on the development branch.*issues\/1999.*status:running/u,
  );
  assert.match(section, /discussions\/1831.*development branch.*Stage the change/u);
  assert.match(section, /DD_DEFAULTS_WATCH_DIGEST/u);
  const candidate = readFileSync('apps/web/src/lib/site-config.ts', 'utf8').match(
    /^\s*version: "([^"]+)"/mu,
  )?.[1];
  assert.ok(candidate, 'the site must identify the current candidate');
  assert.ok(section.includes(`available for testing in v${candidate}`));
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

function docsPages(root) {
  return readdirSync(root, { recursive: true })
    .filter((path) => path.endsWith('.mdx') && !path.startsWith('changelog'))
    .map((path) => `${root}/${path}`);
}

test('config migrate is never run inside the running container', () => {
  const pages = [
    ...readmes,
    ...docsPages('content/docs/current'),
    ...docsPages('content/docs/v1.8'),
  ];
  const offenders = pages.filter((path) =>
    /docker exec[^\n`]*config migrate/u.test(readFileSync(path, 'utf8').replaceAll('\\\n', ' ')),
  );
  assert.deepEqual(offenders, []);
});

test('the v1.8 archive does not install a release candidate', () => {
  const pin = /codeswhat\/drydock:\d+\.\d+\.\d+-rc\./u;
  assert.doesNotMatch(readFileSync('content/docs/v1.8/quickstart/index.mdx', 'utf8'), pin);
  assert.deepEqual(
    docsPages('content/docs/v1.8').filter((path) => pin.test(readFileSync(path, 'utf8'))),
    [],
  );
});

test('features that shipped in v1.8.0 are not labelled as a release candidate', () => {
  const pages = [...readmes, ...docsPages('content/docs/current')];
  assert.deepEqual(
    pages.filter((path) => /v1\.8 RC\b/u.test(readFileSync(path, 'utf8'))),
    [],
  );
});

test('the README integration counts match the names listed', () => {
  const integrations = readFileSync('README.md', 'utf8').split('id="supported-integrations"')[1];
  for (const kind of ['Actions', 'Notifications']) {
    const match = integrations.match(
      new RegExp(`### ${kind} \\((\\d+)\\)\\n\\n(.+)\\n\\nNew in v1\\.9: (.+)\\n`, 'u'),
    );
    assert.ok(match, `${kind} must list the names each release line has`);
    const [, count, earlier, added] = match;
    assert.equal(`${earlier} · ${added}`.split(' · ').length, Number(count), kind);
  }
});

test('config migrate examples never pass an absolute path, which the CLI rejects', () => {
  const pages = [
    ...readmes,
    ...docsPages('content/docs/current'),
    ...docsPages('content/docs/v1.8'),
  ];
  assert.deepEqual(
    pages.filter((path) =>
      /config migrate[^\n`]*--file \//u.test(readFileSync(path, 'utf8').replaceAll('\\\n', ' ')),
    ),
    [],
  );
});

const installDocs = [
  ...readmes,
  ...['current', 'v1.6', 'v1.7', 'v1.8'].flatMap((version) => docsPages(`content/docs/${version}`)),
];
const getStartedPath = 'apps/web/src/components/get-started.tsx';

function yamlBlocks(path) {
  return [...readFileSync(path, 'utf8').matchAll(/^```yaml[^\n]*\n(.*?)^```/gmsu)].map(
    (match) => match[1],
  );
}

// Flattens the JSX of the hardened snippet back into the YAML a visitor sees.
function getStartedCompose() {
  const snippet = readFileSync(getStartedPath, 'utf8')
    .split('function SecureSnippet')[1]
    .split(/<code[^>]*>/u)[1]
    .split('</code>')[0];
  return snippet
    .split('\n')
    .map((line) => line.trim())
    .join('')
    .replaceAll('{SITE_CONFIG.dockerImage}', 'codeswhat/drydock')
    .replace(/<\/?span[^>]*>/gu, '')
    .replace(/\{(["'])((?:\\.|(?!\1)[^\\])*)\1\}/gu, (_, quote, body) =>
      quote === "'" ? body : JSON.parse(`"${body}"`),
    )
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

test('no install example uses a sockguard setting or policy path that is ignored', () => {
  assert.deepEqual(
    [...installDocs, getStartedPath].filter((path) =>
      /SOCKGUARD_CONFIG_FILE|\/etc\/sockguard\/config\.yaml/u.test(readFileSync(path, 'utf8')),
    ),
    [],
  );
});

test('every compose example that runs sockguard can start and be reached', () => {
  const examples = [
    ...installDocs.flatMap((path) => yamlBlocks(path).map((block) => [path, block])),
    [getStartedPath, getStartedCompose()],
  ].filter(([, block]) => /image:\s*codeswhat\/sockguard/u.test(block));
  // 8 READMEs, the current socket-proxy guide, 4 security guides and the website.
  assert.equal(examples.length, 14);
  for (const [path, block] of examples) {
    const { services } = parse(block);
    const { sockguard } = services;
    assert.ok(
      sockguard.environment.some((entry) => entry.startsWith('SOCKGUARD_LISTEN_ADDRESS=')),
      `${path}: listen address`,
    );
    assert.ok(sockguard.group_add?.length, `${path}: group_add`);
    assert.ok(
      sockguard.volumes.some((volume) => volume.includes(':/etc/sockguard/sockguard.yaml')),
      `${path}: policy mount`,
    );
    assert.equal(sockguard.healthcheck, undefined, `${path}: the image has no shell or wget`);
    assert.notEqual(
      services.drydock?.depends_on?.sockguard?.condition,
      'service_healthy',
      `${path}: depends_on`,
    );
  }
});

test('the Portwing Edge example can read the socket and its key', () => {
  for (const version of ['current', 'v1.6', 'v1.7', 'v1.8']) {
    const path = `content/docs/${version}/configuration/agents/index.mdx`;
    const block = yamlBlocks(path).find((yaml) =>
      yaml.includes('image: ghcr.io/codeswhat/portwing'),
    );
    assert.ok(block, path);
    assert.ok(parse(block).services.portwing.group_add?.length, `${path}: group_add`);
    assert.match(
      readFileSync(path, 'utf8'),
      /sudo chown 65532:65532 portwing_ed25519\.pem && sudo chmod 0400 portwing_ed25519\.pem/u,
      path,
    );
  }
});

test('every README has a contributing section that links the guide', () => {
  for (const path of readmes) {
    const content = readFileSync(path, 'utf8');
    assert.match(content, /\(#contributing\)/u, `${path}: contents entry`);
    const section = content.split('id="contributing">')[1]?.split('<h2')[0];
    assert.match(section ?? '', /\]\(CONTRIBUTING\.md\)/u, path);
  }
});
