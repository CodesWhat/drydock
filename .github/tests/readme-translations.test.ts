import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const translatedReadmes = [
  'README.de.md',
  'README.es.md',
  'README.fr.md',
  'README.pl.md',
  'README.pt-BR.md',
  'README.tr.md',
  'README.zh-CN.md',
];
const allReadmes = ['README.md', ...translatedReadmes];
const sourceReadme = readFileSync(`${repoRoot}/README.md`, 'utf8');
const sourceUrls = [...sourceReadme.matchAll(/https?:\/\/[^)<>"\s]+/g)].map(([url]) => url).sort();
const featuresHeadings: Record<string, string> = {
  'README.de.md': 'Funktionen',
  'README.es.md': 'Características',
  'README.fr.md': 'Fonctionnalités',
  'README.pl.md': 'Funkcje',
  'README.pt-BR.md': 'Recursos',
  'README.tr.md': 'Özellikler',
  'README.zh-CN.md': '功能',
};

const balancedTagPairs = [
  { name: 'details', opening: /<details(?:\s[^>]*)?>/g, closing: /<\/details>/g },
  { name: 'summary', opening: /<summary>/g, closing: /<\/summary>/g },
  { name: 'emphasis', opening: /<em>/g, closing: /<\/em>/g },
];

const forbiddenSourceEnglishProse = [
  'This setup puts a socket proxy',
  'nothing changes until you allow it',
  'Drydock no longer reads',
  'This covers the next year',
  'Every release is in',
];

const requiredFragments = [
  'img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases',
  'img.shields.io/github/license/CodesWhat/drydock',
  'img.shields.io/docker/pulls/codeswhat/drydock',
  'codecov.io/gh/CodesWhat/drydock/graph/badge.svg',
  'DD_AUTH_BASIC_ADMIN_HASH',
  '2027',
  '[`DEPRECATIONS.md`](DEPRECATIONS.md)',
  '[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)',
  '[`GOVERNANCE.md`](GOVERNANCE.md)',
  '[`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md)',
  '[`SECURITY.md`](SECURITY.md)',
];

describe.each(translatedReadmes)('%s', (readme) => {
  const content = readFileSync(`${repoRoot}/${readme}`, 'utf8');

  test('carries every current language-neutral README contract', () => {
    for (const fragment of requiredFragments) {
      expect(content, `missing ${fragment}`).toContain(fragment);
    }
  });

  test('carries one upgrade warning covering the store backup and authentication', () => {
    expect(content.match(/^> \[!WARNING\]$/gm)).toHaveLength(1);
    expect(content).toContain('`/store`');
    expect(content).toContain('SQLite');
    expect(content).toContain('`401`');
  });

  test('does not retain superseded release markup', () => {
    expect(content).not.toContain('img.shields.io/badge/version-');
    expect(content).not.toContain('GHCR-150K%2B_pulls');
  });

  test('keeps public README labels in the target language', () => {
    expect(content).toContain(`<h2 id="features">${featuresHeadings[readme]}</h2>`);
  });

  test('carries no per-release highlights block', () => {
    expect(content).not.toMatch(/<summary><strong>[^<]*v\d+\.\d+[^<]*<\/strong><\/summary>/);
    expect(content).not.toContain('id="recent-updates"');
  });

  test('preserves the exact source URL multiset', () => {
    const urls = [...content.matchAll(/https?:\/\/[^)<>"\s]+/g)].map(([url]) => url).sort();

    expect(urls).toEqual(sourceUrls);
  });

  test('does not splice source-English prose into translated copy', () => {
    for (const prose of forbiddenSourceEnglishProse) {
      expect(content, `unexpected source-English prose: ${prose}`).not.toContain(prose);
    }
  });
});

const watchtowerPreviewLink =
  '(https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files)';

describe.each(allReadmes)('%s Watchtower migration', (readme) => {
  const content = readFileSync(`${repoRoot}/${readme}`, 'utf8');

  test('links the Watchtower guide section with the disposable-container preview', () => {
    expect(content).toContain(watchtowerPreviewLink);
  });
});

describe('Watchtower guide preview section', () => {
  const guide = readFileSync(
    `${repoRoot}/content/docs/current/guides/migrating-from-watchtower/index.mdx`,
    'utf8',
  );
  const start = guide.indexOf('\n## Convert your compose files\n');
  const section = guide.slice(start, guide.indexOf('\n## ', start + 1));

  test('keeps the heading the README anchor points at', () => {
    expect(start).toBeGreaterThan(-1);
  });

  test('previews with a disposable container that mounts the Compose directory and passes --file', () => {
    const command = section.match(/```bash\n([\s\S]*?)\n```/)?.[1] ?? '';
    expect(command).toContain('docker run --rm');
    expect(command).toContain('--mount "type=bind,src=$PWD,dst=/migration" --workdir /migration');
    expect(command).toContain('--source watchtower --dry-run --file compose.yaml');
  });

  test('names the first release that ships the Watchtower converter', () => {
    expect(section).toContain('The Watchtower converter and report first ship in `1.9.0-rc.6`.');
  });
});

describe.each(allReadmes)('%s release notes', (readme) => {
  const content = readFileSync(`${repoRoot}/${readme}`, 'utf8');

  test('keeps release highlights in CHANGELOG.md and GitHub Releases, not the README', () => {
    expect(content).not.toMatch(/<summary><strong>[^<]*v\d+\.\d+[^<]*<\/strong><\/summary>/);
    expect(content).toContain('[`CHANGELOG.md`](CHANGELOG.md)');
    expect(content).toContain('https://github.com/CodesWhat/drydock/releases)');
  });
});

describe.each(allReadmes)('%s star history', (readme) => {
  const content = readFileSync(`${repoRoot}/${readme}`, 'utf8');

  test('uses the star-history.com embed and no retired chart source', () => {
    // The third-party embed is back now that api.star-history.com serves
    // charts again. Both theme variants must be wired into the actual <picture>
    // sources and fallback <img>, not merely mentioned somewhere in the file.
    expect(content).toContain(
      'href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left"',
    );
    expect(content).toMatch(
      /<source media="\(prefers-color-scheme: dark\)" srcset="https:\/\/api\.star-history\.com\/chart\?repos=CodesWhat\/drydock&type=timeline&theme=dark&legend=top-left"/,
    );
    expect(content).toMatch(
      /<img[^>]*src="https:\/\/api\.star-history\.com\/chart\?repos=CodesWhat\/drydock&type=timeline&legend=top-left"/,
    );
    // The committed-SVG chart, the self-hosted route and Warpchart are all
    // retired. The self-hosted route is forbidden in any attribute (src/href),
    // absolute or same-origin, but stays mentionable in prose: the v1.6.0
    // release-history bullets describe what shipped and frozen history is
    // never rewritten.
    expect(content).not.toContain('docs/assets/star-history');
    expect(content).not.toMatch(/=["'][^"']*\/api\/star-history/);
    expect(content).not.toContain('getdrydock.com/api/star-history');
    expect(content).not.toContain('warpchart.dev');
  });
});

describe('apps/web source', () => {
  const webSrcRoot = `${repoRoot}/apps/web/src`;
  const webSourceFiles = readdirSync(webSrcRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => /\.(ts|tsx|mjs|js|jsx|json|css|mdx?)$/.test(path));

  test('carries no retired star-history surface', () => {
    // The README embed is the only star-history.com consumer. The website must
    // not grow its own chart route or a Warpchart dependency.
    expect(webSourceFiles.length).toBeGreaterThan(0);
    for (const path of webSourceFiles) {
      const source = readFileSync(path, 'utf8');
      for (const retired of ['/api/star-history', 'warpchart.dev']) {
        expect(source, `${path} references retired surface ${retired}`).not.toContain(retired);
      }
    }
  });
});

describe.each(allReadmes)('%s markup', (readme) => {
  const content = readFileSync(`${repoRoot}/${readme}`, 'utf8');

  test.each(balancedTagPairs)('balances $name tags', ({ opening, closing }) => {
    const openingCount = content.match(opening)?.length ?? 0;
    const closingCount = content.match(closing)?.length ?? 0;

    expect(openingCount).toBe(closingCount);
  });
});

describe.each(allReadmes)('%s length, roadmap and license', (readme) => {
  const content = readFileSync(`${repoRoot}/${readme}`, 'utf8');

  test('stays short enough to scan', () => {
    // The README grew to 564 lines before it was cut to about 150. Longer
    // material belongs in content/docs, the compare pages or CHANGELOG.md.
    expect(content.split('\n').length).toBeLessThan(200);
  });

  test('names no retired v2.0+ items', () => {
    const v2Row = content.split('\n').find((line) => line.startsWith('| **v2.0+**')) ?? '';
    expect(v2Row).not.toBe('');
    expect(v2Row).not.toMatch(/GitOps|canary|kanarya|金丝雀|Wolfi/i);
  });

  test('credits the WUD fork in the license section', () => {
    const license = content.slice(content.indexOf('id="license"'));
    expect(license).toContain('`NOTICE`');
    expect(license).toContain('Manfred Martin');
  });
});
