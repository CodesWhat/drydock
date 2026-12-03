import { vi } from 'vitest';

vi.mock('../runtime.js', () => ({ hasValidCommandPath: () => true }));

import { buildGrypeInvocation, parseGrypeReport } from './grype.js';

const configuration = { timeout: 1000, maxOutputBytes: 1_000_000 };

describe('buildGrypeInvocation platform', () => {
  test('adds --platform before the registry target', () => {
    const invocation = buildGrypeInvocation(
      { image: 'ghcr.io/acme/web:1', platform: 'linux/arm64' },
      configuration,
    );
    expect(invocation.args).toEqual([
      '--output',
      'json',
      '--platform',
      'linux/arm64',
      'registry:ghcr.io/acme/web:1',
    ]);
  });

  test('leaves args alone without a platform', () => {
    const invocation = buildGrypeInvocation({ image: 'ghcr.io/acme/web:1' }, configuration);
    expect(invocation.args).toEqual(['--output', 'json', 'registry:ghcr.io/acme/web:1']);
  });

  test('an operator --platform wins and is not duplicated', () => {
    const invocation = buildGrypeInvocation(
      { image: 'img:1', platform: 'linux/arm64' },
      { ...configuration, extraArgs: ['--platform=linux/amd64'] },
    );
    expect(invocation.args.filter((arg) => arg.startsWith('--platform'))).toEqual([
      '--platform=linux/amd64',
    ]);
  });
});

describe('parseGrypeReport', () => {
  test('returns matches and the reported platform', () => {
    const report = parseGrypeReport(
      JSON.stringify({
        matches: [{ vulnerability: { id: 'CVE-1', severity: 'High' }, artifact: { name: 'a' } }],
        source: { target: { os: 'linux', architecture: 'amd64' } },
      }),
      1_000_000,
    );
    expect(report.vulnerabilities).toHaveLength(1);
    expect(report.reportedPlatform).toBe('linux/amd64');
  });

  test('reports the platform even with no matches array', () => {
    const report = parseGrypeReport(
      JSON.stringify({ source: { target: { os: 'linux', architecture: 'arm64' } } }),
      1_000_000,
    );
    expect(report.vulnerabilities).toEqual([]);
    expect(report.reportedPlatform).toBe('linux/arm64');
  });

  test('leaves the platform undefined when absent', () => {
    expect(parseGrypeReport(JSON.stringify({ matches: [] }), 1_000_000).reportedPlatform).toBe(
      undefined,
    );
  });
});
