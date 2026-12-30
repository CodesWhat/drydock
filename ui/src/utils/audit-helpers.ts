import type { TranslateFn } from '../types/i18n';

export interface AuditEntry {
  id: string;
  timestamp: string;
  action: string;
  containerName: string;
  containerImage?: string;
  fromVersion?: string;
  toVersion?: string;
  updateKind?: 'tag' | 'digest' | 'unknown';
  semverDiff?: 'major' | 'minor' | 'patch' | 'prerelease' | 'unknown';
  triggerName?: string;
  status: 'success' | 'error' | 'info';
  details?: string;
  actor?: string;
}

const DATE_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The instant a picked calendar day starts (`from`) or ends (`to`) in the
 * viewer's own timezone, as an ISO timestamp the audit API takes exactly. A bare
 * date sent as-is would mean the UTC day, which is the wrong 24 hours for anyone
 * not on UTC. Returns undefined for anything that is not a real calendar date.
 */
export function auditDateBound(date: string, bound: 'from' | 'to'): string | undefined {
  const match = DATE_INPUT_PATTERN.exec(date);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const local =
    bound === 'from'
      ? new Date(year, month - 1, day, 0, 0, 0, 0)
      : new Date(year, month - 1, day, 23, 59, 59, 999);
  // Date rolls 2026-02-31 over into March; a day that didn't survive is not a day.
  if (local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== day) {
    return undefined;
  }
  return local.toISOString();
}

export function statusColor(status: string): string {
  if (status === 'success') return 'var(--dd-success-text)';
  if (status === 'error') return 'var(--dd-danger-text)';
  return 'var(--dd-info-text)';
}

export function statusBg(status: string): string {
  if (status === 'success') return 'var(--dd-success-muted)';
  if (status === 'error') return 'var(--dd-danger-muted)';
  return 'var(--dd-info-muted)';
}

export function statusLabel(
  status: string,
  i18n?: { t: (key: string) => string; te: (key: string) => boolean },
): string {
  if (i18n) {
    const key = `auditView.status.${status}`;
    if (i18n.te(key)) return i18n.t(key);
  }
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function actionLabel(
  action: string,
  i18n?: { t: (key: string) => string; te: (key: string) => boolean },
): string {
  if (i18n) {
    const key = `auditView.actions.${action}`;
    if (i18n.te(key)) return i18n.t(key);
  }
  return action
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

const EXACT_ACTION_ICONS = new Map<string, string>([
  ['gpu-threshold', 'gpu'],
  ['container-exited', 'xmark'],
  ['container-oom-killed', 'xmark'],
  ['preview', 'search'],
]);

export function actionIcon(action: string): string {
  const exactIcon = EXACT_ACTION_ICONS.get(action);
  if (exactIcon) return exactIcon;
  if (action.includes('update-available')) return 'updates';
  if (action.includes('update-applied')) return 'check';
  if (action.includes('update-failed')) return 'xmark';
  if (action.includes('notification-delivery-failed')) return 'xmark';
  if (action.includes('security-alert')) return 'security';
  if (action.includes('agent-disconnect')) return 'network';
  if (action.includes('rollback') || action === 'auto-rollback') return 'restart';
  if (action.includes('restart')) return 'restart';
  if (action.includes('start')) return 'play';
  if (action.includes('stop')) return 'stop';
  if (action.includes('added')) return 'containers';
  if (action.includes('removed')) return 'trash';
  if (action.includes('webhook')) return 'bolt';
  if (action.includes('hook')) return 'triggers';
  return 'info';
}

export function targetLabel(
  action: string,
  i18n?: { t: (key: string) => string; te: (key: string) => boolean },
): string {
  if (action === 'gpu-threshold') return i18n?.t('gpuView.title') ?? 'GPU';
  const kind = action.includes('agent-disconnect')
    ? 'agent'
    : action.startsWith('group-policy-')
      ? 'group'
      : 'container';
  if (i18n) {
    const key = `auditView.target.${kind}`;
    if (i18n.te(key)) return i18n.t(key);
  }
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function timeAgo(isoString: string, locale?: string, t?: TranslateFn): string {
  const now = Date.now();
  const then = new Date(isoString).getTime();
  if (Number.isNaN(then)) return isoString;
  const diffMs = now - then;
  const diffSec = Math.floor(Math.max(0, diffMs) / 1000);
  if (diffSec < 60) return t ? t('common.timeAgo.justNow') : 'just now';
  const resolvedLocale = locale ?? 'en';
  const rtf = new Intl.RelativeTimeFormat(resolvedLocale, { numeric: 'always', style: 'short' });
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return rtf.format(-diffMin, 'minute');
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return rtf.format(-diffHr, 'hour');
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return rtf.format(-diffDay, 'day');
  return new Intl.DateTimeFormat(resolvedLocale, { month: 'short', day: 'numeric' }).format(
    new Date(isoString),
  );
}

export function formatAbsoluteTime(isoString: string | null | undefined): string {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** Format an ISO timestamp as a localized age, spelling out months to distinguish minutes. */
export function imageAge(isoString: string | undefined, t?: TranslateFn, locale = 'en'): string {
  if (!isoString) return '\u2014';
  const then = new Date(isoString).getTime();
  if (Number.isNaN(then)) return '\u2014';
  const diffMs = Date.now() - then;
  if (diffMs < 0) {
    return t
      ? t('common.imageAge.now')
      : new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'second');
  }
  const format = (count: number, unit: string) =>
    new Intl.NumberFormat(locale, {
      style: 'unit',
      unit,
      unitDisplay: unit === 'month' ? 'long' : 'narrow',
    }).format(count);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 60) return format(Math.max(1, diffMin), 'minute');
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return format(diffHr, 'hour');
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return format(diffDay, 'day');
  const diffWeek = Math.floor(diffDay / 7);
  if (diffDay < 60) return format(diffWeek, 'week');
  const diffMonth = Math.floor(diffDay / 30.44);
  if (diffMonth < 12) return format(diffMonth, 'month');
  const diffYear = Math.floor(diffDay / 365.25);
  return format(diffYear, 'year');
}
