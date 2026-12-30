import type {
  SecurityEmptyState,
  SecurityRuntimeStatus,
  SecurityRuntimeToolStatus,
  SecurityViewEmptyStateInput,
  SeveritySummaryCounts,
  Vulnerability,
} from './securityViewTypes';

type TranslateFn = (key: string) => string;
type ParamTranslateFn = (key: string, params: Record<string, unknown>) => string;

export const severityOrder: Record<string, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
  UNKNOWN: 4,
};

export function severityColor(sev: string) {
  if (sev === 'CRITICAL') return { bg: 'var(--dd-danger-muted)', text: 'var(--dd-danger-text)' };
  if (sev === 'HIGH') return { bg: 'var(--dd-warning-muted)', text: 'var(--dd-warning-text)' };
  if (sev === 'MEDIUM') return { bg: 'var(--dd-caution-muted)', text: 'var(--dd-caution-text)' };
  return { bg: 'var(--dd-info-muted)', text: 'var(--dd-info-text)' };
}

export function severityIcon(sev: string): string {
  if (sev === 'CRITICAL') return 'warning';
  if (sev === 'HIGH') return 'chevrons-up';
  if (sev === 'MEDIUM') return 'neutral';
  return 'chevron-down';
}

export function statusBadgeTone(status: SecurityRuntimeToolStatus['status']) {
  if (status === 'ready') {
    return { bg: 'var(--dd-success-muted)', text: 'var(--dd-success-text)' };
  }
  if (status === 'missing') {
    return { bg: 'var(--dd-danger-muted)', text: 'var(--dd-danger-text)' };
  }
  return { bg: 'var(--dd-neutral-muted)', text: 'var(--dd-neutral-text)' };
}

export function chooseLatestTimestamp(current: string | null, candidate: unknown): string | null {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return current;
  }

  if (!current) {
    return candidate;
  }

  const currentDate = new Date(current);
  const candidateDate = new Date(candidate);
  if (Number.isNaN(candidateDate.getTime())) {
    return current;
  }
  if (Number.isNaN(currentDate.getTime())) {
    return candidate;
  }
  return candidateDate.getTime() > currentDate.getTime() ? candidate : current;
}

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) {
    return 'unknown';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toISOString();
}

const ASSET_DIGEST_DISPLAY_LENGTH = 19; // "sha256:" plus 12 hex chars

export function providerAssetDetails(
  asset: SecurityRuntimeStatus['assets'][number],
  t: ParamTranslateFn,
): string[] {
  const details: string[] = [];
  if (asset.version)
    details.push(t('securityView.runtimeTools.assetVersion', { version: asset.version }));
  if (asset.resolvedDigest) {
    details.push(
      t('securityView.runtimeTools.assetDigest', {
        digest: asset.resolvedDigest.slice(0, ASSET_DIGEST_DISPLAY_LENGTH),
      }),
    );
  }
  if (asset.databaseUpdatedAt) {
    details.push(
      t('securityView.runtimeTools.assetDatabaseUpdated', {
        updatedAt: formatTimestamp(asset.databaseUpdatedAt),
      }),
    );
  }
  if (asset.cacheUpdatedAt) {
    details.push(
      t('securityView.runtimeTools.assetCacheUpdated', {
        updatedAt: formatTimestamp(asset.cacheUpdatedAt),
      }),
    );
  }
  return details;
}

export function providerTooltip(
  provider: { provider: string; message: string },
  assets: SecurityRuntimeStatus['assets'],
  t: ParamTranslateFn,
): string {
  const asset = assets.find((candidate) => candidate.provider === provider.provider);
  return [provider.message, ...(asset ? providerAssetDetails(asset, t) : [])].join(' · ');
}

export function normalizeSeverityCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

export function fixablePercent(fixable: number, total: number): string {
  if (total <= 0) return '0';
  const pct = (fixable / total) * 100;
  return pct === 100 || pct === 0 ? String(pct) : pct.toFixed(1).replace(/\.0$/, '');
}

export function fixableColor(fixable: number, total: number): string {
  if (total <= 0) return 'var(--dd-neutral-text)';
  const pct = (fixable / total) * 100;
  if (pct >= 90) return 'var(--dd-success-text)';
  if (pct >= 60) return 'var(--dd-caution-text)';
  return 'var(--dd-warning-text)';
}

export function highestSeverity(summary: SeveritySummaryCounts): string {
  if (summary.critical > 0) return 'CRITICAL';
  if (summary.high > 0) return 'HIGH';
  if (summary.medium > 0) return 'MEDIUM';
  return 'LOW';
}

export function severityLabel(sev: string, t: TranslateFn): string {
  if (sev === 'CRITICAL') return t('securityView.filters.severityCritical');
  if (sev === 'HIGH') return t('securityView.filters.severityHigh');
  if (sev === 'MEDIUM') return t('securityView.filters.severityMedium');
  if (sev === 'LOW') return t('securityView.filters.severityLow');
  return sev;
}

export function toSafeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-');
}

export function toSafeExternalUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmedValue = value.trim();
  if (trimmedValue.length === 0) {
    return null;
  }

  try {
    const url = new URL(trimmedValue);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return trimmedValue;
    }
  } catch {
    return null;
  }

  return null;
}

export function buildSecurityEmptyState(
  input: SecurityViewEmptyStateInput,
  t: TranslateFn,
): SecurityEmptyState {
  if (!input.hasVulnerabilityData) {
    if (input.scannerSetupNeeded) {
      return {
        title: t('securityView.emptyState.noDataTitle'),
        description: input.scannerMessage || t('securityView.emptyState.scannerNotReady'),
        showSetupGuide: true,
        showScanButton: false,
      };
    }

    return {
      title: t('securityView.emptyState.noDataTitle'),
      description: t('securityView.emptyState.runScanHint'),
      showSetupGuide: false,
      showScanButton: true,
    };
  }

  return {
    title: t('securityView.emptyState.noMatchTitle'),
    description: null,
    showSetupGuide: false,
    showScanButton: false,
  };
}

export type VulnExportFormat = 'json' | 'csv';

function escapeCsvField(value: string): string {
  const sanitizedValue = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${sanitizedValue.replace(/"/g, '""')}"`;
}

const VULN_CSV_COLUMNS = [
  'ID',
  'Severity',
  'Package',
  'Version',
  'Fixed In',
  'Title',
  'Target',
  'URL',
] as const;

export function vulnReportToCsv(vulns: Vulnerability[]): string {
  const rows = [VULN_CSV_COLUMNS.map(escapeCsvField).join(',')];
  for (const v of vulns) {
    rows.push(
      [
        escapeCsvField(v.id),
        escapeCsvField(v.severity),
        escapeCsvField(v.package),
        escapeCsvField(v.version),
        escapeCsvField(v.fixedIn ?? ''),
        escapeCsvField(v.title ?? ''),
        escapeCsvField(v.target ?? ''),
        escapeCsvField(v.primaryUrl ?? ''),
      ].join(','),
    );
  }
  return rows.join('\n');
}

export function vulnReportToJson(vulns: Vulnerability[]): string {
  const exported = vulns.map((v) => ({
    id: v.id,
    severity: v.severity,
    package: v.package,
    version: v.version,
    fixedIn: v.fixedIn,
    title: v.title ?? null,
    target: v.target ?? null,
    url: v.primaryUrl ?? null,
  }));
  return JSON.stringify(exported, null, 2);
}
