import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The PagerDuty and Scaleway provider tests carry fake credentials
// (routingkey 'abcdef1234567890', secretkey 'sck-12345678') that the default
// generic-api-key rule flags. .gitleaksignore pinned them by commit SHA, and
// every squash merge or promotion sync mints a new SHA for the same lines, so
// the Secrets job failed again after each one (#1701). .gitleaks.toml now
// allowlists them by exact test path plus exact fake value. This test drives
// gitleaks against the repo's real config to prove the allowlist holds for
// those fixtures and stays narrow: other paths and other values still fire.
//
// The fake values are assembled from fragments at run time so this file's own
// source never contains the finding shape (the Secrets job scans it too).
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const gitleaksConfigPath = join(repoRoot, '.gitleaks.toml');

const pagerdutyPath = 'app/triggers/providers/pagerduty/Pagerduty.test.ts';
const scalewayPath = 'app/registries/providers/scaleway/Scaleway.test.ts';

const fakeRoutingValue = ['abcdef', '1234567890'].join('');
const fakeScalewayValue = ['sck', '12345678'].join('-');
const realisticValue = ['k8Jd92', 'LpQx7Z', 'r4Vm1T', 'b6Wn3Y'].join('');

const routingKeyName = ['routing', 'key'].join('');
const scalewayKeyName = ['secret', 'key'].join('');

interface GitleaksFinding {
  RuleID: string;
  File: string;
}

function runGitleaks(scanDir: string): GitleaksFinding[] {
  const reportPath = join(scanDir, 'report.json');
  // Same invocation shape as scripts/scan-secrets.sh: cd into the tree and
  // scan "." so reported paths are repo-relative and the allowlist `paths`
  // regexes are exercised the way real CI exercises them.
  execFileSync(
    'gitleaks',
    [
      'dir',
      '.',
      '--config',
      gitleaksConfigPath,
      '--no-banner',
      '--report-format',
      'json',
      '--report-path',
      reportPath,
      '--exit-code',
      '0',
    ],
    { cwd: scanDir, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const raw = readFileSync(reportPath, 'utf8').trim();
  return raw === '' || raw === 'null' ? [] : (JSON.parse(raw) as GitleaksFinding[]);
}

function scanFile(relativePath: string, content: string): GitleaksFinding[] {
  const workspace = mkdtempSync(join(tmpdir(), 'drydock-gitleaks-fixture-'));
  try {
    const filePath = join(workspace, relativePath);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
    return runGitleaks(workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

// Skipped where the binary is absent so the suite stays runnable without it;
// CI installs gitleaks in ci-verify.yml.
const hasGitleaks = spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!hasGitleaks)('gitleaks provider fixture allowlist', () => {
  it('allows the fake PagerDuty routing key in Pagerduty.test.ts', () => {
    const content = `const config = {\n  ${routingKeyName}: '${fakeRoutingValue}',\n};\n`;
    expect(scanFile(pagerdutyPath, content)).toEqual([]);
  });

  it('allows the fake Scaleway secret key in Scaleway.test.ts', () => {
    const content = `const config = {\n  ${scalewayKeyName}: '${fakeScalewayValue}',\n};\n`;
    expect(scanFile(scalewayPath, content)).toEqual([]);
  });

  it('still reports the same fake value in another file', () => {
    const content = `const config = {\n  ${routingKeyName}: '${fakeRoutingValue}',\n};\n`;
    const findings = scanFile('app/triggers/providers/other/Other.test.ts', content);
    expect(findings.map((finding) => finding.RuleID)).toContain('generic-api-key');
  });

  it.each([
    ['pagerduty', pagerdutyPath, routingKeyName],
    ['scaleway', scalewayPath, scalewayKeyName],
  ])('still reports a different credential inside the %s test file', (_label, path, keyName) => {
    const content = `const config = {\n  ${keyName}: '${realisticValue}',\n};\n`;
    const findings = scanFile(path, content);
    expect(findings.map((finding) => finding.RuleID)).toContain('generic-api-key');
  });
});
