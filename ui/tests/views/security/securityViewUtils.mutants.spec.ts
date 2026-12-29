import type { Vulnerability } from '@/views/security/securityViewTypes';
import {
  buildSecurityEmptyState,
  chooseLatestTimestamp,
  fixableColor,
  fixablePercent,
  formatTimestamp,
  highestSeverity,
  normalizeSeverityCount,
  providerAssetDetails,
  providerTooltip,
  severityLabel,
  severityOrder,
  toSafeExternalUrl,
  toSafeFileName,
  vulnReportToCsv,
  vulnReportToJson,
} from '@/views/security/securityViewUtils';

const t = (key: string) => `t:${key}`;
const tp = (key: string, params: Record<string, unknown>) => `${key}|${JSON.stringify(params)}`;

function vuln(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: 'CVE-1',
    severity: 'HIGH',
    package: 'pkg',
    version: '1.0',
    fixedIn: '1.1',
    title: 'Title',
    target: 'tgt',
    primaryUrl: 'https://x.test',
    image: 'img',
    publishedDate: '2026-01-01',
    ...overrides,
  };
}

describe('securityViewUtils mutants', () => {
  it('orders severities from critical to unknown', () => {
    expect(severityOrder).toEqual({ CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 });
  });

  describe('chooseLatestTimestamp', () => {
    it('ignores non-string and empty candidates even with no current value', () => {
      expect(chooseLatestTimestamp(null, undefined)).toBeNull();
      expect(chooseLatestTimestamp(null, 42)).toBeNull();
      expect(chooseLatestTimestamp(null, '')).toBeNull();
      expect(chooseLatestTimestamp('2026-01-01T00:00:00Z', 42)).toBe('2026-01-01T00:00:00Z');
      expect(chooseLatestTimestamp('2026-01-01T00:00:00Z', '')).toBe('2026-01-01T00:00:00Z');
    });

    it('takes the candidate when current is null, even if it predates the epoch', () => {
      expect(chooseLatestTimestamp(null, '1960-01-01T00:00:00Z')).toBe('1960-01-01T00:00:00Z');
    });

    it('keeps current when both are unparseable', () => {
      expect(chooseLatestTimestamp('garbage-a', 'garbage-b')).toBe('garbage-a');
    });

    it('keeps current when the candidate is unparseable and takes candidate over bad current', () => {
      expect(chooseLatestTimestamp('2026-01-01T00:00:00Z', 'nope')).toBe('2026-01-01T00:00:00Z');
      expect(chooseLatestTimestamp('nope', '2026-01-01T00:00:00Z')).toBe('2026-01-01T00:00:00Z');
    });

    it('keeps current on an equal instant', () => {
      expect(chooseLatestTimestamp('2026-03-01T10:00:00Z', '2026-03-01T10:00:00.000Z')).toBe(
        '2026-03-01T10:00:00Z',
      );
    });

    it('picks the later of two valid timestamps', () => {
      expect(chooseLatestTimestamp('2026-03-01T10:00:00Z', '2026-03-02T10:00:00Z')).toBe(
        '2026-03-02T10:00:00Z',
      );
      expect(chooseLatestTimestamp('2026-03-02T10:00:00Z', '2026-03-01T10:00:00Z')).toBe(
        '2026-03-02T10:00:00Z',
      );
    });
  });

  describe('formatTimestamp', () => {
    it('handles empty, invalid and valid values', () => {
      expect(formatTimestamp(null)).toBe('unknown');
      expect(formatTimestamp(undefined)).toBe('unknown');
      expect(formatTimestamp('')).toBe('unknown');
      expect(formatTimestamp('not-a-date')).toBe('not-a-date');
      expect(formatTimestamp('2026-03-01T10:00:00Z')).toBe('2026-03-01T10:00:00.000Z');
    });
  });

  describe('providerAssetDetails and providerTooltip', () => {
    const base = { provider: 'trivy', backend: 'docker', configuredImage: 'img', state: 'ready' };

    it('lists only the present details, truncating the digest to 19 chars', () => {
      const asset = {
        ...base,
        version: '1.2.3',
        resolvedDigest: `sha256:${'a'.repeat(12)}${'b'.repeat(20)}`,
        databaseUpdatedAt: '2026-03-01T10:00:00Z',
        cacheUpdatedAt: '2026-03-02T10:00:00Z',
      } as never;
      expect(providerAssetDetails(asset, tp)).toEqual([
        'securityView.runtimeTools.assetVersion|{"version":"1.2.3"}',
        `securityView.runtimeTools.assetDigest|{"digest":"sha256:${'a'.repeat(12)}"}`,
        'securityView.runtimeTools.assetDatabaseUpdated|{"updatedAt":"2026-03-01T10:00:00.000Z"}',
        'securityView.runtimeTools.assetCacheUpdated|{"updatedAt":"2026-03-02T10:00:00.000Z"}',
      ]);
      expect(providerAssetDetails(base as never, tp)).toEqual([]);
    });

    it('joins the message with the details of the matching provider asset only', () => {
      const assets = [
        { ...base, provider: 'grype', version: '9.9' },
        { ...base, provider: 'trivy', version: '1.0' },
      ] as never;
      expect(providerTooltip({ provider: 'trivy', message: 'ready' }, assets, tp)).toBe(
        'ready · securityView.runtimeTools.assetVersion|{"version":"1.0"}',
      );
      expect(providerTooltip({ provider: 'syft', message: 'only msg' }, assets, tp)).toBe(
        'only msg',
      );
    });
  });

  describe('normalizeSeverityCount', () => {
    it('normalizes odd inputs', () => {
      expect(normalizeSeverityCount('3')).toBe(0);
      expect(normalizeSeverityCount(Number.NaN)).toBe(0);
      expect(normalizeSeverityCount(Number.POSITIVE_INFINITY)).toBe(0);
      expect(normalizeSeverityCount(-1)).toBe(0);
      expect(normalizeSeverityCount(0)).toBe(0);
      expect(normalizeSeverityCount(4.9)).toBe(4);
    });
  });

  describe('fixablePercent and fixableColor', () => {
    it('formats percentages', () => {
      expect(fixablePercent(0, 0)).toBe('0');
      expect(fixablePercent(1, -5)).toBe('0');
      expect(fixablePercent(0, 10)).toBe('0');
      expect(fixablePercent(10, 10)).toBe('100');
      expect(fixablePercent(1, 2)).toBe('50');
      expect(fixablePercent(1, 3)).toBe('33.3');
      expect(fixablePercent(2, 3)).toBe('66.7');
      expect(fixablePercent(1, 8)).toBe('12.5');
    });

    it('picks colors at the thresholds', () => {
      expect(fixableColor(0, 0)).toBe('var(--dd-neutral-text)');
      expect(fixableColor(9, 10)).toBe('var(--dd-success-text)');
      expect(fixableColor(89, 100)).toBe('var(--dd-caution-text)');
      expect(fixableColor(6, 10)).toBe('var(--dd-caution-text)');
      expect(fixableColor(59, 100)).toBe('var(--dd-warning-text)');
    });
  });

  describe('highestSeverity and severityLabel', () => {
    it('walks the severity ladder', () => {
      expect(highestSeverity({ critical: 1, high: 1, medium: 1, low: 1 })).toBe('CRITICAL');
      expect(highestSeverity({ critical: 0, high: 1, medium: 1, low: 1 })).toBe('HIGH');
      expect(highestSeverity({ critical: 0, high: 0, medium: 1, low: 1 })).toBe('MEDIUM');
      expect(highestSeverity({ critical: 0, high: 0, medium: 0, low: 1 })).toBe('LOW');
    });

    it('labels each severity and passes unknown values through', () => {
      expect(severityLabel('CRITICAL', t)).toBe('t:securityView.filters.severityCritical');
      expect(severityLabel('HIGH', t)).toBe('t:securityView.filters.severityHigh');
      expect(severityLabel('MEDIUM', t)).toBe('t:securityView.filters.severityMedium');
      expect(severityLabel('LOW', t)).toBe('t:securityView.filters.severityLow');
      expect(severityLabel('UNKNOWN', t)).toBe('UNKNOWN');
    });
  });

  describe('toSafeFileName', () => {
    it('keeps safe characters and collapses each run of unsafe ones to one dash', () => {
      expect(toSafeFileName('Az09._-x')).toBe('Az09._-x');
      expect(toSafeFileName('a b  c/d')).toBe('a-b-c-d');
      expect(toSafeFileName('a:b:c')).toBe('a-b-c');
      expect(toSafeFileName('@@')).toBe('-');
      expect(toSafeFileName('{a}[b]`c`~')).toBe('-a-b-c-');
    });
  });

  describe('toSafeExternalUrl', () => {
    it('returns the trimmed url for http(s) only', () => {
      expect(toSafeExternalUrl('  https://x.test/a  ')).toBe('https://x.test/a');
      expect(toSafeExternalUrl('http://x.test')).toBe('http://x.test');
      expect(toSafeExternalUrl('javascript:alert(1)')).toBeNull();
      expect(toSafeExternalUrl('ftp://x.test')).toBeNull();
      expect(toSafeExternalUrl('not a url')).toBeNull();
      expect(toSafeExternalUrl('   ')).toBeNull();
      expect(toSafeExternalUrl('')).toBeNull();
      expect(toSafeExternalUrl(null)).toBeNull();
      expect(toSafeExternalUrl(undefined)).toBeNull();
    });
  });

  describe('buildSecurityEmptyState', () => {
    it('covers each branch with exact fields', () => {
      expect(
        buildSecurityEmptyState(
          { hasVulnerabilityData: false, scannerSetupNeeded: true, scannerMessage: 'msg' } as never,
          t,
        ),
      ).toEqual({
        title: 't:securityView.emptyState.noDataTitle',
        description: 'msg',
        showSetupGuide: true,
        showScanButton: false,
      });
      expect(
        buildSecurityEmptyState(
          { hasVulnerabilityData: false, scannerSetupNeeded: true, scannerMessage: '' } as never,
          t,
        ).description,
      ).toBe('t:securityView.emptyState.scannerNotReady');
      expect(
        buildSecurityEmptyState(
          { hasVulnerabilityData: false, scannerSetupNeeded: false, scannerMessage: 'x' } as never,
          t,
        ),
      ).toEqual({
        title: 't:securityView.emptyState.noDataTitle',
        description: 't:securityView.emptyState.runScanHint',
        showSetupGuide: false,
        showScanButton: true,
      });
      expect(
        buildSecurityEmptyState(
          { hasVulnerabilityData: true, scannerSetupNeeded: true } as never,
          t,
        ),
      ).toEqual({
        title: 't:securityView.emptyState.noMatchTitle',
        description: null,
        showSetupGuide: false,
        showScanButton: false,
      });
    });
  });

  describe('exports', () => {
    it('writes the CSV header and rows with quoting and formula guards', () => {
      const csv = vulnReportToCsv([
        vuln({ id: '=1+1', title: 'say "hi"' }),
        vuln({ id: '+a', severity: '-b', package: '@c', version: '\td', fixedIn: '\re' }),
        vuln({
          id: 'mid=dle',
          fixedIn: null,
          title: undefined,
          target: undefined,
          primaryUrl: undefined,
        }),
      ]);
      const lines = csv.split('\n');
      expect(lines[0]).toBe(
        '"ID","Severity","Package","Version","Fixed In","Title","Target","URL"',
      );
      expect(lines[1]).toBe(
        '"\'=1+1","HIGH","pkg","1.0","1.1","say ""hi""","tgt","https://x.test"',
      );
      expect(csv).toContain('"\'+a","\'-b","\'@c","\'\td","\'\re"');
      expect(lines[lines.length - 1]).toBe('"mid=dle","HIGH","pkg","1.0","","","",""');
    });

    it('writes the JSON export with null defaults', () => {
      const json = JSON.parse(
        vulnReportToJson([
          vuln(),
          vuln({ fixedIn: null, title: undefined, target: undefined, primaryUrl: undefined }),
        ]),
      );
      expect(json[0]).toEqual({
        id: 'CVE-1',
        severity: 'HIGH',
        package: 'pkg',
        version: '1.0',
        fixedIn: '1.1',
        title: 'Title',
        target: 'tgt',
        url: 'https://x.test',
      });
      expect(json[1]).toMatchObject({ fixedIn: null, title: null, target: null, url: null });
      expect(vulnReportToJson([vuln()])).toContain('\n  {\n    "id"');
    });
  });
});
