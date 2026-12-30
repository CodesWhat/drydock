import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';

const RC_VERSION = '1.10.0-rc.2';
const BUILD_CANDIDATE = '1.10.0-rc.2';
const STABLE_VERSION = '1.9.0';
const PREV_RC_VERSION = '1.10.0-rc.1';
const RC_DATE = '2026-12-30';
const RC_DISPLAY_DATE = 'December 30, 2026';
const DOC_ROOTS = [
  'content/docs/current',
  'content/docs/v1.7',
  'content/docs/v1.6',
  'content/docs/v1.5',
];
const RELEASE_REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const BROAD_401_CLAIM =
  /(?:all|every) API (?:call|request)s?(?: (?:is|are) rejected with| returns?) `401`/iu;

test('the current self-tracking example stays on the v1.10 release-candidate train', () => {
  const configuration = read('content/docs/current/configuration/index.mdx');
  const selfTracking = configuration.slice(configuration.indexOf('# drydock self tracking'));
  const includePattern = selfTracking.match(/dd\.tag\.include=([^'\n]+)/u)?.[1];
  assert.ok(includePattern, 'self-tracking must declare its candidate filter');
  const filter = new RegExp(includePattern.replaceAll('$$', '$'), 'u');
  for (const candidate of [RC_VERSION, '1.10.0-rc.3', '1.10.0-rc.10']) {
    assert.ok(filter.test(candidate), `self-tracking must accept ${candidate}`);
  }
  for (const candidate of ['latest', '1.6.1', '1.7.0-rc.24', '1.8.0-rc.15', '1.9.0', '1.10.0']) {
    assert.ok(!filter.test(candidate), `self-tracking must stay off ${candidate}`);
  }
});

test('self-update examples allow manual updates within the candidate train', () => {
  const guide = read('content/docs/current/configuration/self-update/index.mdx');
  const examples = [...guide.matchAll(/```yaml\n([\s\S]*?)\n```/gu)]
    .map((match) => parseYaml(match[1]).services?.drydock)
    .filter(Boolean);
  assert.equal(examples.length, 3);
  for (const example of examples) {
    assert.equal(example.image, `codeswhat/drydock:${RC_VERSION}`);
    assert.ok((example.labels ?? []).includes('dd.action.include=local'));
    assert.ok(example.environment.includes('DD_ACTION_DOCKER_LOCAL_PRUNE=true'));
    assert.ok(example.environment.includes('DD_ACTION_DOCKER_LOCAL_AUTO=onauto'));
    const pattern = example.labels.find((label) => label.startsWith('dd.tag.include='));
    assert.ok(pattern, 'self-update must opt into candidate tag discovery');
    const filter = new RegExp(pattern.slice('dd.tag.include='.length).replaceAll('$$', '$'), 'u');
    assert.ok(filter.test('1.10.0-rc.2'));
    assert.ok(!filter.test('1.10.0'));
    assert.ok(!filter.test('1.9.0'));
    assert.ok(!filter.test('1.8.0-rc.15'));
  }
});

function read(path) {
  return readFileSync(path, 'utf8');
}

test('the Watchtower deployment and migration command use the release image', () => {
  const guide = read('content/docs/current/guides/migrating-from-watchtower/index.mdx');
  const compose = guide.match(/```yaml\n([\s\S]*?)\n```/u)?.[1];
  assert.ok(compose, 'the guide must show a Compose deployment');
  const image = `codeswhat/drydock:${RC_VERSION}`;
  assert.equal(parseYaml(compose).services?.drydock?.image, image);
  const migration = guide.match(/```bash\n([\s\S]*?)\n```/u)?.[1];
  assert.ok(
    migration?.includes(`${image} /home/node/app/dist/index.js config migrate`),
    `the migration command must use ${image}`,
  );
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function extractMarkdownSection(document, heading) {
  const sectionStart = document.indexOf(`${heading}\n`);
  assert.notEqual(sectionStart, -1, `missing Markdown section: ${heading}`);
  const nextSectionStart = document.indexOf('\n## ', sectionStart + heading.length + 1);
  return document.slice(sectionStart, nextSectionStart === -1 ? undefined : nextSectionStart);
}

function assertReleaseRedirectAllowlist(name, section) {
  assert.doesNotMatch(section, /\b3xx\b/iu, `${name} must not use generic 3xx wording`);
  assert.doesNotMatch(
    section,
    /\b3(?!01|02|03|07|08)\d{2}\b/u,
    `${name} must not list an unapproved 3xx status`,
  );
  for (const status of RELEASE_REDIRECT_STATUSES) {
    assert.match(section, new RegExp(`\\b${status}\\b`, 'u'), `${name} must list HTTP ${status}`);
  }
}

test('public release surfaces identify the v1.10 release candidate', () => {
  const readme = read('README.md');
  const siteConfig = read('apps/web/src/lib/site-config.ts');
  const updates = read('content/docs/current/updates/index.mdx');
  const appApi = read('content/docs/current/api/app.mdx');
  const agentApi = read('content/docs/current/api/agent.mdx');
  const portwingApi = read('content/docs/current/api/portwing.mdx');
  const quickstart = read('content/docs/current/quickstart/index.mdx');
  const changelog = read('CHANGELOG.md');

  const stableVersion = siteConfig.match(/stableVersion: "([^"]+)"/u)?.[1];
  assert.ok(stableVersion);
  for (const path of ['DEPRECATIONS.md', 'content/docs/current/deprecations/index.mdx']) {
    assert.ok(read(path).includes(`v${stableVersion} is the latest stable release`));
  }
  assert.ok(quickstart.includes(`latest stable release (v${stableVersion})`));
  for (const tag of ['1', 'latest']) {
    const row = quickstart.split('\n').find((line) => line.startsWith(`| \`${tag}\` |`));
    assert.ok(row?.includes(`\`${stableVersion}\``));
  }

  if (RC_VERSION === '1.8.0-rc.14') {
    for (const path of [
      'content/docs/current/index.mdx',
      'content/docs/current/updates/index.mdx',
    ]) {
      const warning = read(path);
      assert.ok(warning.includes('CVE-2026-111760'));
      assert.ok(warning.includes('Avoid all Git operations on untrusted repositories or objects'));
      assert.ok(warning.includes('recursive clones'));
    }
  }

  const escapedRcVersion = escapeRegExp(RC_VERSION);
  // RC_VERSION is either a prerelease (e.g. 1.6.0-rc.6) or, at the GA cut, the plain base
  // version (e.g. 1.6.0). Both shapes drive every assertion below directly from the
  // constant — no shape-specific literal is hand-maintained, and no shape throws.
  const rcSuffixMatch = /^(.*-rc\.)(\d+)$/u.exec(RC_VERSION);

  // The README version badge reads live from shields' github/v/release endpoint,
  // so there is no static badge string to assert against RC_VERSION — but the
  // live badge itself must be present, compared as a whole URL rather than a
  // substring so the scanner can't mistake this for URL sanitization.
  const badgeUrls = [...readme.matchAll(/<img src="([^"]+)"/gu)].map((m) => m[1]);
  assert.ok(
    badgeUrls.includes(
      'https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release',
    ),
    'README must carry the live release badge',
  );
  assert.doesNotMatch(readme, /<summary><strong>[^<]*v\d+\.\d+[^<]*<\/strong><\/summary>/u);
  assert.match(siteConfig, new RegExp(`version: "${escapedRcVersion}"`, 'u'));
  assert.ok(updates.includes(`## v${RC_VERSION} Highlights - ${RC_DISPLAY_DATE}`));
  // The app and agent APIs report the base version as `version` and the full build
  // identity as `build`. A GA image is the promoted candidate, so at the GA cut the
  // build example keeps naming a candidate of that base version rather than the base.
  const escapedBaseVersion = escapeRegExp(RC_VERSION.replace(/-rc\.\d+$/u, ''));
  const buildPattern = rcSuffixMatch ? escapedRcVersion : `${escapedBaseVersion}-rc\\.\\d+`;
  assert.match(
    appApi,
    new RegExp(`"version":"${escapedBaseVersion}"`, 'u'),
    'the app API example must show the base version',
  );
  assert.match(
    appApi,
    new RegExp(`"build":"${buildPattern}"`, 'u'),
    'the app API example build must name a release candidate (at GA, the one it was promoted from)',
  );
  assert.equal(
    agentApi.match(new RegExp(`"version": "${escapedBaseVersion}"`, 'gu'))?.length,
    2,
    'the agent list and dd:ack examples must both show the base version',
  );
  assert.equal(
    agentApi.match(new RegExp(`"build": "${buildPattern}"`, 'gu'))?.length,
    2,
    'the agent list and dd:ack examples must both show the build identity',
  );
  for (const [name, page] of [
    ['app', appApi],
    ['agent', agentApi],
  ]) {
    assert.doesNotMatch(
      page,
      /"version":\s*"\d+\.\d+\.\d+-/u,
      `${name} API examples must not show a prerelease as the version`,
    );
  }
  assert.match(portwingApi, /"version": "1\.0\.0-rc\.1"/u);
  assert.match(
    portwingApi,
    new RegExp(`"drydockVersion": "${escapeRegExp(BUILD_CANDIDATE)}"`, 'u'),
  );
  assert.match(
    quickstart,
    new RegExp(`Use \`${escapeRegExp(RC_VERSION.split('.').slice(0, 2).join('.'))}-rc\` only`, 'u'),
  );

  if (rcSuffixMatch) {
    // Prerelease shape: the quickstart tag matrix must show this exact candidate as an
    // "Immutable release candidate" row, and must not still show any OTHER rc number under
    // the same prefix (a stale/un-bumped candidate row left behind by a partial release cut).
    const [, rcPrefix, rcNumber] = rcSuffixMatch;
    assert.match(
      quickstart,
      new RegExp(`\\| \`${escapedRcVersion}\` \\| Immutable release candidate`, 'u'),
    );
    assert.doesNotMatch(
      quickstart,
      new RegExp(
        `\\| \`${escapeRegExp(rcPrefix)}(?!${rcNumber}\\b)\\d+\` \\| Immutable release candidate`,
        'u',
      ),
    );
  } else {
    // GA shape: the quickstart tag matrix must list this exact GA tag as its own row (the
    // backtick+pipe delimiters mean an un-bumped `X.Y.Z-rc.N` row does NOT satisfy this),
    // and no release-candidate row may still be present for this release line.
    assert.match(quickstart, new RegExp(`\\| \`${escapedRcVersion}\` \\|`, 'u'));
    assert.doesNotMatch(
      quickstart,
      new RegExp(`\\| \`${escapedRcVersion}-rc\\.\\d+\` \\| Immutable release candidate`, 'u'),
    );
  }

  assert.ok(changelog.includes(`## [${RC_VERSION}] - ${RC_DATE}`));
  assert.ok(
    changelog.includes(
      `[Unreleased]: https://github.com/CodesWhat/drydock/compare/v${RC_VERSION}...HEAD`,
    ),
  );
  assert.ok(
    changelog.includes(
      `[${RC_VERSION}]: https://github.com/CodesWhat/drydock/compare/v${PREV_RC_VERSION}...v${RC_VERSION}`,
    ),
  );
});

test('GA pins the promoted build and keeps frozen 1.6 tags on their own line', () => {
  const quickstart = read('content/docs/current/quickstart/index.mdx');
  const changelog = read('CHANGELOG.md');
  assert.ok(
    quickstart
      .split('\n')
      .includes('| `1.9.0` | Immutable exact GA release, promoted unchanged from `1.9.0-rc.15` |'),
  );
  for (const tag of ['1.6', '1.6.1']) {
    const row = quickstart.split('\n').find((line) => line.startsWith(`| \`${tag}\` |`));
    assert.ok(row?.includes('frozen 1.6 line'));
  }
  const notes = extractMarkdownSection(changelog, '## [1.9.0] - 2026-12-27');
  assert.ok(notes.includes('Promotes `1.9.0-rc.15` to GA unchanged.'));
  assert.ok(notes.includes('schema 21'));
});

test('release-note section extraction stops at the next level-two heading', () => {
  assert.equal(
    extractMarkdownSection('## Target\nkeep\n\n## Later\nignore\n', '## Target'),
    '## Target\nkeep\n',
  );
});

test('release-note redirect contracts reject broad, missing, and unlisted statuses', () => {
  const exactAllowlist = '301, 302, 303, 307, or 308';

  assert.doesNotThrow(() => assertReleaseRedirectAllowlist('valid notes', exactAllowlist));
  assert.throws(() => assertReleaseRedirectAllowlist('broad notes', 'all 3xx statuses'));
  assert.throws(() =>
    assertReleaseRedirectAllowlist('unlisted status notes', `${exactAllowlist}, or 304`),
  );
  assert.throws(() => assertReleaseRedirectAllowlist('missing status notes', '301, 302, 303, 307'));
});

test('historical rc.10 notes preserve its post-promotion fixes', () => {
  const changelog = extractMarkdownSection(read('CHANGELOG.md'), '## [1.7.0-rc.10] — 2026-09-04');
  const updates = extractMarkdownSection(
    read('content/docs/current/updates/index.mdx'),
    '## v1.7.0-rc.10 Highlights - September 4, 2026 {#v170-rc10-highlights--september-4-2026}',
  );

  for (const issue of [972]) {
    const issueLink = `https://github.com/CodesWhat/drydock/issues/${issue}`;
    const pullLink = `https://github.com/CodesWhat/drydock/pull/${issue}`;
    assert.ok(
      changelog.includes(issueLink) || changelog.includes(pullLink),
      `CHANGELOG.md must link issue/PR #${issue}`,
    );
    assert.ok(
      updates.includes(issueLink) || updates.includes(pullLink),
      `updates page must link issue/PR #${issue}`,
    );
  }

  for (const pull of [996, 998, 1001]) {
    const pullLink = `https://github.com/CodesWhat/drydock/pull/${pull}`;
    assert.ok(updates.includes(pullLink), `updates page must link PR #${pull}`);
  }

  for (const fragment of ['`once=true`', '`watch()`', '`just-debounce`', 'batch retry buffer']) {
    assert.ok(changelog.includes(fragment), `CHANGELOG.md must include ${fragment}`);
    assert.ok(updates.includes(fragment), `updates page must include ${fragment}`);
  }
});

test('v1.9.0 is stable and v1.8.1 remains in the release history', () => {
  const siteConfig = read('apps/web/src/lib/site-config.ts');
  const siteContent = read('apps/web/src/lib/site-content.ts');
  const updates = read('content/docs/current/updates/index.mdx');
  const quickstart = read('content/docs/current/quickstart/index.mdx');
  const readme = read('README.md');
  const changelog = read('CHANGELOG.md');

  assert.match(siteConfig, /stableVersion: "1\.9\.0"/u);
  assert.match(siteConfig, new RegExp(`version: "${escapeRegExp(RC_VERSION)}"`, 'u'));
  assert.match(
    siteContent,
    /version: "v1\.8\.1",[\s\S]{0,500}?status: "released",[\s\S]{0,100}?border-emerald-500/u,
  );
  assert.ok(updates.includes('## v1.8.1 Highlights - December 14, 2026'));
  assert.ok(updates.includes('## v1.8.0 Highlights - December 7, 2026'));
  assert.ok(updates.includes('GHSA-37g9-w4hg-h9qr'));
  assert.ok(updates.includes('`DD_EXPERIMENTAL_PORTWING=false`'));
  assert.ok(quickstart.includes('| `1.8.1` | Immutable exact GA release'));
  assert.ok(readme.includes('| **v1.9** | Stable |'));
  assert.ok(changelog.includes('## [1.8.1] - 2026-12-14'));
  assert.ok(changelog.includes('## [1.8.0] - 2026-12-07'));
  assert.ok(
    changelog.includes('[1.8.1]: https://github.com/CodesWhat/drydock/compare/v1.8.0...v1.8.1'),
  );
  assert.ok(
    changelog.includes('[1.8.0]: https://github.com/CodesWhat/drydock/compare/v1.7.0...v1.8.0'),
  );
});

test('stable 1.6 and retained 1.7 docs remain available when current advances to 1.10', () => {
  const siteContent = read('apps/web/src/lib/site-content.ts');
  const docsVersions = read('apps/web/scripts/docs-versions.mjs');
  const v16Changelog = read('content/docs/v1.6/changelog/index.mdx');
  const archivedChangelog = read('content/docs/v1.5/changelog/index.mdx');
  const docsReadme = read('content/docs/README.md');

  assert.match(
    siteContent,
    /version: "v1\.6\.0",[\s\S]{0,500}?status: "released",[\s\S]{0,100}?border-emerald-500/u,
  );
  assert.match(
    siteContent,
    new RegExp(
      `version: "v${escapeRegExp(STABLE_VERSION)}",[\\s\\S]{0,500}?status: "released",[\\s\\S]{0,100}?border-emerald-500`,
      'u',
    ),
  );
  assert.match(
    docsVersions,
    /\{ slug: "v1\.10", source: "current", title: "v1\.10" \},\s+\{ slug: "v1\.9", source: "v1\.9", title: "v1\.9" \},\s+\{ slug: "v1\.8", source: "v1\.8", title: "v1\.8" \},\s+\{ slug: "v1\.7", source: "v1\.7", title: "v1\.7" \},\s+\{ slug: "v1\.6", source: "v1\.6", title: "v1\.6" \},\s+\{ slug: "v1\.5", source: "v1\.5", title: "v1\.5" \}/u,
  );
  assert.match(v16Changelog, /^## \[1\.6\.0\] — 2026-08-11$/mu);
  assert.doesNotMatch(v16Changelog, /^## \[Unreleased\]$/mu);
  assert.doesNotMatch(v16Changelog, /^\[Unreleased\]:/mu);
  assert.doesNotMatch(v16Changelog, /^## \[1\.7\.0-rc\.1\]/mu);
  assert.match(archivedChangelog, /^## \[1\.5\.2\] — 2026-07-13$/mu);
  assert.doesNotMatch(archivedChangelog, /^## \[Unreleased\]$/mu);
  assert.doesNotMatch(archivedChangelog, /^\[Unreleased\]:/mu);
  assert.doesNotMatch(archivedChangelog, /^## \[1\.6\.0-rc\.1\]/mu);
  assert.match(docsReadme, /`v1\.5\/`, `v1\.4\/`, `v1\.3\/`: archived documentation/u);
  assert.match(
    docsReadme,
    /`v1\.6\/`: frozen 1\.6 documentation, initialized from the published v1\.6\.0 docs/u,
  );
  assert.match(docsReadme, /## Versioned-doc correction policy/u);
  assert.match(
    docsReadme,
    /Known-bad commands, unsafe credential examples, and incorrect behavior claims are corrected/u,
  );
  for (const relativePath of readdirSync('content/docs/v1.5', { recursive: true })) {
    if (typeof relativePath === 'string' && relativePath.endsWith('.mdx')) {
      assert.doesNotMatch(
        read(`content/docs/v1.5/${relativePath}`),
        /codeswhat\/drydock(?![:/@A-Za-z0-9._-])/u,
        `content/docs/v1.5/${relativePath} must pin Drydock images to the archived release`,
      );
    }
  }
});

test('README reads the pull count live from Docker Hub instead of a typed figure', () => {
  const readme = read('README.md');
  const badgeUrls = [...readme.matchAll(/<img src="([^"]+)"/gu)].map((m) => m[1]);
  assert.ok(
    badgeUrls.includes(
      'https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub',
    ),
    'README must carry the live Docker Hub pulls badge',
  );
  assert.doesNotMatch(readme, /GHCR-150K%2B_pulls/u);
});

test('current and archived docs prevent unsafe copy-paste configuration', () => {
  for (const root of DOC_ROOTS) {
    const gar = read(`${root}/configuration/registries/gar/index.mdx`);
    const dhi = read(`${root}/configuration/registries/dhi/index.mdx`);
    const hub = read(`${root}/configuration/registries/hub/index.mdx`);
    const gotify = read(`${root}/configuration/triggers/gotify/index.mdx`);
    const http = read(`${root}/configuration/triggers/http/index.mdx`);
    const rocketchat = read(`${root}/configuration/triggers/rocketchat/index.mdx`);
    const imgsets = read(`${root}/configuration/watchers/popular-imgsets.mdx`);
    const securityGuide = read(`${root}/guides/security/index.mdx`);

    assert.doesNotMatch(gar, /DD_REGISTRY_GAR_PRIVATE_PRIVATEKEY=/u);
    assert.match(gar, /DD_REGISTRY_GAR_PRIVATE_PRIVATEKEY__FILE=\/run\/secrets\/gar_private_key/u);
    assert.doesNotMatch(gar, /-----BEGIN PRIVATE KEY-----/u);
    assert.doesNotMatch(
      hub,
      /TOKEN[^\n]{0,180}(?:removed in|accepted as an alias until) v1\.6\.0/u,
    );
    if (root.endsWith('/v1.5')) {
      assert.match(hub, /`LOGIN` must be paired with `PASSWORD` or deprecated `TOKEN`/u);
      assert.match(dhi, /Required with `PASSWORD` or deprecated `TOKEN`/u);
      assert.doesNotMatch(
        dhi,
        /TOKEN[^\n]{0,180}(?:removed in|accepted as an alias until) v1\.6\.0/u,
      );
    } else {
      assert.match(hub, /`LOGIN`\+`PASSWORD`, `LOGIN`\+`TOKEN`/u);
      assert.match(dhi, /Required with `PASSWORD` or `TOKEN`/u);
    }
    assert.match(gotify, /DD_NOTIFICATION_GOTIFY_LOCAL_TOKEN=your-gotify-app-token/u);
    assert.doesNotMatch(gotify, /AWp8A\.TbBO3xpn4/u);
    assert.ok(http.includes('"includeTags":"^\\\\d+\\\\.\\\\d+\\\\.\\\\d+$"'));
    assert.match(rocketchat, /DD_NOTIFICATION_ROCKETCHAT_LOCAL_USER_ID=your-rocketchat-user-id/u);
    assert.match(
      rocketchat,
      /DD_NOTIFICATION_ROCKETCHAT_LOCAL_AUTH_TOKEN=your-rocketchat-auth-token/u,
    );
    assert.doesNotMatch(
      rocketchat,
      /jDdn8oh9BfJKnWdDY|Rbqz90hnkRyVwRfcmE5PzkP5Pqwml_fo7ZUXzxv2_zx/u,
    );
    const imgsetExamples = {
      HOMEASSISTANT: '2026.7.0',
      TRAEFIK: '3.5.0',
      CADDY: '2.10.0',
      NGINX: '1.29.0',
      POSTGRES: '17.5',
      REDIS: '8.0',
      NODE: '22.14.0-alpine',
      N8N: '1.100.0',
      ADGUARDHOME: 'v0.107.0',
    };
    const imgsetPatterns = [
      ...imgsets.matchAll(/^ {2}- DD_WATCHER_LOCAL_IMGSET_([A-Z0-9]+)_TAG_INCLUDE=(.+)$/gmu),
    ];
    assert.equal(imgsetPatterns.length, Object.keys(imgsetExamples).length);
    for (const [, name, pattern] of imgsetPatterns) {
      assert.doesNotMatch(pattern, /\\\\/u);
      assert.match(imgsetExamples[name], new RegExp(pattern.replaceAll('$$', '$'), 'u'));
    }
    assert.match(securityGuide, /dd\.update\.mode=infrastructure/u);
    assert.match(
      securityGuide,
      /The socket proxy can use infrastructure self-update because its own container mounts the Docker socket directly/u,
    );
    assert.match(
      securityGuide,
      /DD_AUTH_BASIC_ADMIN_HASH=\$\$argon2id\$\$v=19\$\$m=65536,t=3,p=4\$\$\.\.\./u,
    );
  }
});

test('current and archived registry and trigger examples remain operational', () => {
  for (const root of DOC_ROOTS) {
    const gcr = read(`${root}/configuration/registries/gcr/index.mdx`);
    const ibmcr = read(`${root}/configuration/registries/ibmcr/index.mdx`);
    const logApi = read(`${root}/api/log.mdx`);
    const registryApi = read(`${root}/api/registry.mdx`);
    const triggers = read(`${root}/configuration/triggers/index.mdx`);

    assert.match(gcr, /<Tab value="Docker Compose">[\s\S]*?```yaml[\s\S]*?<\/Tab>/u);
    assert.match(gcr, /<Tab value="Docker">[\s\S]*?```bash[\s\S]*?docker run/u);
    if (root === 'content/docs/current' || root === 'content/docs/v1.7') {
      assert.equal(gcr.match(/YOUR_SERVICE_ACCOUNT_PRIVATE_KEY/gu)?.length, 2);
      assert.doesNotMatch(gcr, /^### .*\[[^\]]+\]\(https:/mu);
    }
    assert.match(gcr, /Effective March 18, 2025/u);
    assert.doesNotMatch(gcr, /All `gcr\.io` traffic is now transparently served/u);
    assert.match(gcr, /Artifact Registry Reader \(`roles\/artifactregistry\.reader`\)/u);
    assert.match(
      gcr,
      /https:\/\/docs\.cloud\.google\.com\/artifact-registry\/docs\/docker\/authentication#json-key/u,
    );
    assert.doesNotMatch(gcr, /container-registry\/docs\/advanced-authentication/u);
    assert.ok(!ibmcr.includes('\\{REGISTRY_NAME\\}'));
    assert.match(registryApi, /"id": "agent1\.hub\.private"/u);
    assert.match(registryApi, /"agent": "agent1"/u);
    assert.doesNotMatch(registryApi, /dXNlcm5hbWU6cGFzc3dvcmQ=/u);
    assert.match(registryApi, /"auth": "\[REDACTED\]"/u);
    assert.match(logApi, /"component": "registry\.hub\.public"/u);
    assert.match(logApi, /"component": "api"/u);
    assert.doesNotMatch(logApi, /"component": "(?:registry:hub|api:websocket)"/u);
    assert.match(
      triggers,
      /^ {2}-e 'DD_NOTIFICATION_SMTP_GMAIL_SIMPLEBODY=[^'\n]+' \\\n {2}codeswhat\/drydock(?::1\.10\.0-rc\.2|:v1\.5\.2)?$/mu,
    );
    assert.doesNotMatch(triggers, /^ {2}\.\.\.$/mu);
  }
});

test('current and archived container summaries document the runtime response', () => {
  for (const root of DOC_ROOTS) {
    const containerApi = read(`${root}/api/container.mdx`);

    assert.match(containerApi, /"updatesAvailable": 4/u);
    assert.match(containerApi, /"hotUpdates": 1/u);
    assert.match(containerApi, /"matureUpdates": 3/u);
    assert.match(
      containerApi,
      /\| `containers\.updatesAvailable` \| integer \| Number of containers with an available update \|/u,
    );
    assert.match(
      containerApi,
      /\| `hotUpdates` \| integer \| Number of containers with an available update whose `updateMaturityLevel` is `hot` \|/u,
    );
    assert.match(
      containerApi,
      /\| `matureUpdates` \| integer \| Number of containers with an available update whose `updateMaturityLevel` is `mature` or `established` \|/u,
    );
  }
});

test('current and archived provider setup remains copy-paste safe', () => {
  for (const root of DOC_ROOTS) {
    const oidc = read(`${root}/configuration/authentications/oidc/index.mdx`);
    const alicr = read(`${root}/configuration/registries/alicr/index.mdx`);
    const hub = read(`${root}/configuration/registries/hub/index.mdx`);
    const custom = read(`${root}/configuration/registries/custom/index.mdx`);
    const ocir = read(`${root}/configuration/registries/ocir/index.mdx`);
    const quay = read(`${root}/configuration/registries/quay/index.mdx`);
    const webhooks = read(`${root}/configuration/webhooks/index.mdx`);
    const command = read(`${root}/configuration/triggers/command/index.mdx`);
    const gotify = read(`${root}/configuration/triggers/gotify/index.mdx`);
    const storage = read(`${root}/configuration/storage/index.mdx`);
    const security = read(`${root}/guides/security/index.mdx`);
    const triggerApi = read(`${root}/api/trigger.mdx`);
    const apprise = read(`${root}/configuration/triggers/apprise/index.mdx`);
    const slack = read(`${root}/configuration/triggers/slack/index.mdx`);

    assert.doesNotMatch(oidc, /DD_AUTH_OIDC_AUTHENTIK_REDIRECT=true # optional[^\n]*\\/u);
    const authentikDocker = oidc.match(
      /<Tab value="Docker \(Authentik\)">[\s\S]*?```bash\n([\s\S]*?)```/u,
    )?.[1];
    const dexDocker = oidc.match(
      /<Tab value="Docker \(Dex\)">[\s\S]*?```bash\n([\s\S]*?)```/u,
    )?.[1];
    assert.ok(authentikDocker, `${root} must contain the Authentik Docker command`);
    assert.ok(dexDocker, `${root} must contain the Dex Docker command`);
    assert.doesNotMatch(authentikDocker, /DD_AUTH_OIDC_AUTHENTIK_REDIRECT/u);
    assert.doesNotMatch(dexDocker, /DD_AUTH_OIDC_DEX_LOGOUTURL/u);
    assert.match(oidc, /Opt in to direct Authentik redirect/u);
    assert.match(oidc, /Opt in to a real Dex logout endpoint/u);
    assert.match(oidc, /DD_AUTH_OIDC_DEX_DISCOVERY=[^\n]+\\\n {2}\.\.\.\n {2}codeswhat\/drydock/u);
    for (const hostname of [
      'registry.REGION.aliyuncs.com',
      'registry-intl.REGION.aliyuncs.com',
      'cr.aliyuncs.com',
      'cr.aliyuncs.com.cn',
    ]) {
      assert.ok(alicr.includes(hostname), `${root} AliCR docs must contain ${hostname}`);
    }
    assert.match(hub, /DD_REGISTRY_HUB_PUBLIC_(?:TOKEN|PASSWORD)=example-token/u);
    assert.match(hub, /Concatenate `login:password`/u);
    assert.match(hub, /if your login is `johndoe`/u);
    assert.match(hub, /am9obmRvZTpleGFtcGxlLXRva2Vu/u);
    assert.doesNotMatch(hub, /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/iu);
    assert.equal(hub.indexOf('base64encode.org'), -1);
    assert.match(hub, /Base64 is encoding, not encryption/u);
    assert.match(hub, /printf '%s' 'johndoe:example-token' \| base64/u);
    assert.doesNotMatch(custom, /localhost:500/u);
    assert.notEqual(custom.indexOf('https://registry.example.com'), -1);
    assert.match(ocir, /bare `ocir\.io` hostname and subdomains such as `iad\.ocir\.io`/u);
    assert.match(ocir, /tenancy-namespace\/user@example\.com/u);
    assert.match(ocir, /tenancy-namespace\/identity-domain\/user@example\.com/u);
    if (root === 'content/docs/current' || root === 'content/docs/v1.7') {
      assert.equal(ocir.match(/YOUR_BASE64_AUTH/gu)?.length, 2);
    } else {
      assert.equal(
        ocir.match(/dGVuYW5jeS9vcmFjbGVpZGVudGl0eWNsb3Vkc2VydmljZS91c2VyQGV4YW1wbGUuY29tOnh4eHh4/gu)
          ?.length,
        2,
      );
    }
    assert.doesNotMatch(ocir, /dGVuYW5jeS91c2VyOnh4eHh4/u);
    assert.equal(quay.match(/YOUR_QUAY_ROBOT_TOKEN/gu)?.length, 2);
    assert.doesNotMatch(
      quay,
      /BA8JI3Y2BWQDH849RYT3YD5J0J6CYEORYTQMMJK364B4P88VPTJIAI704L0BBP8D6CYE4P88V/u,
    );
    assert.doesNotMatch(webhooks, /All webhook requests require a Bearer token/u);
    assert.match(webhooks, /`\/api\/v1\/webhook\/\*` requests require a Bearer token/u);
    assert.match(
      webhooks,
      /`POST \/api\/v1\/webhooks\/registry` does not use Bearer authentication/u,
    );
    assert.match(webhooks, /DD_SERVER_WEBHOOK_SECRET=your-registry-webhook-secret/u);
    assert.match(webhooks, /raw request body with HMAC-SHA256/u);
    if (root.endsWith('/current') || root.endsWith('/v1.7')) {
      // Both canonical examples quote the expansion, and neither unquoted form
      // survives anywhere in the page.
      assert.match(
        command,
        /-e 'DD_ACTION_COMMAND_LOCAL_CMD=echo "\$\{display_name\}" can be updated to "\$\{update_kind_remote_value\}"' \\\n/u,
      );
      assert.match(
        command,
        /- DD_ACTION_COMMAND_LOCAL_CMD=echo "\$\$\{display_name\}" can be updated to "\$\$\{update_kind_remote_value\}"\n/u,
      );
      assert.doesNotMatch(command, /=echo \$+\{display_name\}/u);
    } else {
      // v1.6 and v1.5 are byte-for-byte bound to their published GA docs trees
      // by release-docs-archive.test.mjs, so the pre-hardening example is what
      // they must keep carrying.
      assert.match(
        command,
        /-e 'DD_ACTION_COMMAND_LOCAL_CMD=echo \$\{display_name\} can be updated to \$\{update_kind_remote_value\}' \\\n/u,
      );
    }
    assert.match(command, /-v \$\{PWD\}\/drydock\/trigger\.sh:\/drydock\/trigger\.sh \\\n/u);
    assert.match(storage, /-v \/path-on-my-host:\/store \\\n/u);
    assert.match(security, /DD_AUTH_OIDC_SSO_DISCOVERY=/u);
    assert.doesNotMatch(security, /DD_AUTH_OIDC_(?:ISSUER|CLIENT_ID|CLIENT_SECRET|REDIRECT_URI)=/u);
    assert.doesNotMatch(security, /setup prompt on first access/u);
    assert.match(security, /Fresh installs require authentication configuration before access/u);
    assert.doesNotMatch(apprise, /sns:\/\/[A-Z0-9]{20}\//u);
    assert.match(apprise, /replace-with-sns-access-key/u);
    assert.doesNotMatch(slack, /xox[pboa]-/u);
    assert.match(slack, /replace-with-slack-token/u);
    assert.equal(triggerApi.match(/-d "\$CONTAINER"/gu)?.length, 2);
    assert.doesNotMatch(triggerApi, /-d \$CONTAINER/u);
    assert.match(gotify, /The Gotify app token \|/u);
    assert.doesNotMatch(gotify, /Gotify app token url/u);
    assert.doesNotMatch(security, /npx argon2-cli/u);
    assert.match(
      security,
      /printf '%s' 'your-password' \| argon2 "\$\(openssl rand -base64 32\)" -id -m 16 -t 3 -p 4 -l 64 -e/u,
    );

    const registryRoot = `${root}/configuration/registries`;
    for (const relativePath of readdirSync(registryRoot, { recursive: true })) {
      if (typeof relativePath === 'string' && relativePath.endsWith('.mdx')) {
        assert.ok(
          !read(`${registryRoot}/${relativePath}`).includes('\\{REGISTRY_NAME\\}'),
          `${registryRoot}/${relativePath} must use a copyable registry placeholder`,
        );
      }
    }
  }
});

test('current and archived docs describe destructive and recovery behavior accurately', () => {
  for (const root of DOC_ROOTS) {
    const actions = read(`${root}/configuration/actions/index.mdx`);
    const authentications = read(`${root}/configuration/authentications/index.mdx`);
    const security = read(`${root}/configuration/security/index.mdx`);
    const selfUpdate = read(`${root}/configuration/self-update/index.mdx`);
    const deprecations = read(`${root}/deprecations/index.mdx`);

    assert.match(
      actions,
      /\*\*Delete\*\*[\s\S]{0,180}?Remove the container from Drydock tracking/u,
    );
    assert.match(actions, /does not delete the runtime container/u);
    if (root !== 'content/docs/v1.5') {
      // v1.6 removed the warn-and-serve grandfather path: upgrades fail closed like fresh installs.
      assert.match(
        authentications,
        /Authentication protects protected API routes and UI data unless anonymous access is enabled\. Fresh installs and upgrades alike must opt in with `DD_ANONYMOUS_AUTH_CONFIRM=true`/u,
      );
      // Frozen archives keep the dash form the current page no longer uses.
      assert.match(
        authentications,
        root === 'content/docs/current'
          ? /Upgrade, no auth configured, no `DD_ANONYMOUS_AUTH_CONFIRM` \| Starts fail-closed\. Protected API requests return `401`; auth discovery\/status stays public; `\/health` returns `503`/u
          : /Upgrade, no auth configured, no `DD_ANONYMOUS_AUTH_CONFIRM` \| Starts fail-closed — protected API requests return `401`; auth discovery\/status stays public; `\/health` returns `503`/u,
      );
      assert.match(
        authentications,
        /The SPA shell may still load, but it cannot read protected application data/u,
      );
      assert.doesNotMatch(authentications, /refuses to start/u);
      assert.doesNotMatch(authentications, BROAD_401_CLAIM);
      assert.doesNotMatch(authentications, /retain anonymous access with a startup warning/u);
    } else {
      // The 1.5.x archive documents the grandfather path that line actually shipped with.
      assert.match(
        authentications,
        /Authentication protects all API routes and UI views unless anonymous access is enabled\. Fresh installs must opt in with `DD_ANONYMOUS_AUTH_CONFIRM=true`/u,
      );
      assert.match(
        authentications,
        /legacy upgrades without configured authentication retain anonymous access with a startup warning/u,
      );
    }
    assert.match(security, /sbom\?format=\{format\}/u);
    assert.doesNotMatch(security, /sbom\?format=\\\{format\\\}/u);
    assert.doesNotMatch(selfUpdate, /zero downtime/iu);
    assert.match(selfUpdate, /stops the old container before starting its replacement/u);
    assert.match(selfUpdate, /`queued` and `pulling` self-update phases expire at startup/u);
    assert.match(
      selfUpdate,
      /Fresh in-progress self-updates outside `pulling` receive a 10-minute grace window/u,
    );
    assert.match(selfUpdate, /must be re-triggered manually/u);
    assert.match(
      selfUpdate,
      /uses the bind-mounted socket from that infrastructure container's own specification/u,
    );
    assert.doesNotMatch(selfUpdate, /bind-mounted socket from Drydock's container directly/u);
    assert.match(deprecations, /Detection methods and warning behavior vary by feature/u);
    assert.doesNotMatch(deprecations, /emit warnings at startup or in the UI/u);
  }
});

test('v1.6 fail-closed upgrade docs preserve public auth routes and health semantics', () => {
  const readme = read('README.md');
  const changelog = read('CHANGELOG.md');
  const deprecations = read('DEPRECATIONS.md');

  for (const document of [changelog, deprecations]) {
    assert.match(document, /protected API requests? (?:are rejected with|return) `401`/u);
    assert.match(
      document,
      /auth(?:entication)? discovery\/status (?:routes )?remain(?:s)? public/u,
    );
    assert.match(document, /`\/health` (?:reports|returns) `503`/u);
    assert.doesNotMatch(document, BROAD_401_CLAIM);
  }

  // The README only points at DEPRECATIONS.md, but it must not overstate the 401.
  assert.match(readme, /protected API requests return `401`/u);
  assert.match(readme, /\[`DEPRECATIONS\.md`\]\(DEPRECATIONS\.md\)/u);
  assert.doesNotMatch(readme, BROAD_401_CLAIM);
  assert.match(deprecations, /the process continues running/u);
  assert.doesNotMatch(deprecations, /refusing to serve/u);
});

test('security policy distinguishes stable and prerelease support', () => {
  const security = read('SECURITY.md');

  assert.ok(
    security.includes('| Latest stable release (v1.9.0, GA 2026-12-27) | :white_check_mark: |'),
  );
  assert.ok(security.includes('| Previous stable release (v1.8.2) | :white_check_mark: |'));
  assert.ok(
    security.includes('Support for the v1.7 line ended when v1.8.2 shipped on 2026-12-27.'),
  );
  assert.ok(read('content/docs/current/quickstart/index.mdx').includes('Before using these tags'));
  assert.match(security, /Latest stable release/u);
  assert.ok(
    security.includes(
      `| Latest v1.10 release candidate (v${RC_VERSION}, opt-in testing) | :white_check_mark: |`,
    ),
  );
  assert.doesNotMatch(security, /Latest v1\.9 release candidate/u);
  assert.doesNotMatch(security, /v1\.8\.1-rc\.1/u);
  assert.match(security, /Older release candidates are not patched/u);
  assert.doesNotMatch(security, /\|\s*latest\s*\|/iu);
});

test('release notes explain the v1.8.0 Portwing workaround and when to remove it', () => {
  const changelog = read('CHANGELOG.md');
  const release = (version) => changelog.split(`\n## [${version}]`)[1]?.split('\n## [')[0] ?? '';
  assert.match(release('1.8.0'), /unauthenticated client can crash the process/u);
  assert.match(release('1.8.0'), /DD_EXPERIMENTAL_PORTWING=false/u);
  assert.match(release('1.8.1'), /DD_EXPERIMENTAL_PORTWING=false[^\n]*remove it after upgrading/u);
});

test('Quickstart gives a registry-aware stable tag fallback for Compose and Docker CLI', () => {
  const quickstart = read('content/docs/current/quickstart/index.mdx');
  const fallback =
    quickstart
      .split('\n\n')
      .find((paragraph) => paragraph.includes('(https://github.com/CodesWhat/drydock/releases)')) ??
    '';
  assert.match(fallback, /supported stable release available in both places/u);
  assert.match(fallback, /\b(?:replace|substitute)\b/iu);
  assert.match(fallback, /\bCompose\b/u);
  assert.match(fallback, /\bDocker CLI\b/u);
  assert.match(fallback, /`codeswhat\/drydock:1\.9\.0`/u);
  assert.match(fallback, /`ghcr\.io\/codeswhat\/drydock:1\.9\.0`/u);
  assert.match(fallback, /`quay\.io\/codeswhat\/drydock:1\.9\.0`/u);
});

test('current and archived release examples use consistent tags, filenames, dates, and anchors', () => {
  for (const root of DOC_ROOTS) {
    const verification = read(`${root}/guides/verifying-releases/index.mdx`);
    const quickstart = read(`${root}/quickstart/index.mdx`);
    const appApi = read(`${root}/api/app.mdx`);

    assert.match(verification, /The examples on this page use `v1\.5\.2` as a placeholder/u);
    assert.doesNotMatch(verification, /TAG="v1\.5\.0(?:-rc\.9)?"/u);
    assert.equal(verification.match(/^TAG="v1\.5\.2"$/gmu)?.length, 2);
    // `current` gained a third `gh attestation verify` example (the container
    // SBOM attestation) alongside the pre-existing image and tarball
    // provenance examples; the frozen v1.5/v1.6 archives predate that
    // section and still carry only the original two.
    const expectedSignerWorkflowMatches =
      root === 'content/docs/current' || root === 'content/docs/v1.7' ? 3 : 2;
    assert.equal(
      verification.match(
        /--signer-workflow CodesWhat\/drydock\/\.github\/workflows\/release-cut\.yml/gu,
      )?.length,
      expectedSignerWorkflowMatches,
    );
    assert.doesNotMatch(verification, /release workflow on the matching tag/u);
    assert.doesNotMatch(verification, /offline-capable/u);
    assert.match(verification, /Verification is not fully offline/u);
    assert.match(verification, /Sigstore's trusted root through TUF/u);
    for (const image of [
      'ghcr.io/codeswhat/drydock:1.5.2',
      'docker.io/codeswhat/drydock:1.5.2',
      'quay.io/codeswhat/drydock:1.5.2',
      'oci://ghcr.io/codeswhat/drydock:1.5.2',
    ]) {
      assert.ok(verification.includes(image), `${root} docs must contain ${image}`);
    }
    for (const suffix of ['', '.sha256', '.sig', '.pem', '.bundle', '.intoto.jsonl']) {
      assert.ok(verification.includes(`drydock-\${TAG}.tar.gz${suffix}`));
    }
    assert.ok(verification.includes('curl -fsSLO "${BASE_URL}/${ARCHIVE}.bundle"'));
    assert.doesNotMatch(verification, /drydock-v<tag>\.tar\.gz/u);
    assert.doesNotMatch(quickstart, /\/docs\/configuration\/watchers\/#docker-socket-security/u);
    assert.equal(
      quickstart.match(/\/docs\/configuration\/watchers#docker-socket-security/gu)?.length,
      3,
    );
    assert.match(appApi, /"checkedAt": "2026-03-18T19:33:00\.000Z"/u);
    assert.match(appApi, /drydock-debug-dump-2026-03-18T19-33-00-000Z\.json/u);
  }

  assert.match(
    read('.gitattributes'),
    /^# Suppress whitespace-error checks for versioned source snapshots during Git validation\.$/mu,
  );
  assert.match(read('.gitattributes'), /^content\/docs\/v1\.6\/\*\* -whitespace$/mu);
  assert.match(read('.gitattributes'), /^content\/docs\/v1\.5\/\*\* -whitespace$/mu);
});

for (const [path, introduction] of [
  ['api/agent.mdx', 'first shipped in Drydock v1.8.0-rc.1'],
  ['configuration/storage/index.mdx', 'first appears in v1.8.0-rc.1'],
  ['configuration/agents/index.mdx', 'first shipped in Drydock v1.8.0-rc.1'],
  ['configuration/config-file/index.mdx', 'editors were introduced in v1.8.0-rc.1'],
  ['configuration/watchers/index.mdx', 'editor was introduced in v1.8.0-rc.1'],
  ['configuration/triggers/index.mdx', 'editors were introduced in v1.8.0-rc.1'],
]) {
  test(`${path} preserves the first v1.8 candidate introduction`, () => {
    const document = read(`content/docs/current/${path}`);
    assert.ok(document.includes(introduction));
    assert.ok(document.includes(RC_VERSION), 'the current candidate remains identified');
  });
}

test('release-family option version markers preserve their RC1 introduction', () => {
  const watchers = read('content/docs/current/configuration/watchers/index.mdx');
  const eligibility = read('content/docs/current/configuration/actions/update-eligibility.mdx');
  for (const key of [
    'DD_WATCHER_{watcher_name}_MATURITY_SKIP_RELEASES',
    'DD_WATCHER_{watcher_name}_MATURITY_RELEASE_FALLBACK_DAYS',
    'dd.updatePolicy.maturitySkipReleases',
    'dd.updatePolicy.maturityReleaseFallbackDays',
  ]) {
    const row = watchers.split('\n').find((line) => line.includes(`\`${key}\``));
    assert.ok(row?.includes('v1.8.0-rc.1:'), key);
  }
  const blocker = eligibility
    .split('\n')
    .find((line) => line.startsWith('| `maturity-releases-not-reached`'));
  assert.ok(blocker?.includes('v1.8.0-rc.1:'));
});

function findStrayRcPins(text, expectedVersion) {
  const pins = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(/drydock:(\d+\.\d+\.\d+-rc\.\d+)(?![\w.-])/gu)) {
      if (match[1] !== expectedVersion) {
        pins.push({ line: index + 1, pin: match[0] });
      }
    }
  }
  return pins;
}

function listDocFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...listDocFiles(path));
    } else if (/\.mdx?$/u.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

test('findStrayRcPins flags only rc image tags that differ from the expected version', () => {
  const text = [
    'image: codeswhat/drydock:1.9.0-rc.15',
    'image: ghcr.io/codeswhat/drydock:1.9.0-rc.1',
    'host: drydock:3000',
    'image: codeswhat/drydock:1.5.2',
  ].join('\n');
  assert.deepEqual(findStrayRcPins(text, '1.9.0-rc.15'), [{ line: 2, pin: 'drydock:1.9.0-rc.1' }]);
  assert.equal(findStrayRcPins(text, '1.9.0').length, 2);
});

test('current deployment examples carry no prerelease image pins', () => {
  const stray = [];
  for (const file of listDocFiles('content/docs/current')) {
    for (const { line, pin } of findStrayRcPins(read(file), RC_VERSION)) {
      stray.push(`${file}:${line}: ${pin}`);
    }
  }
  assert.deepEqual(stray, [], `stray rc image pins:\n${stray.join('\n')}`);
});
