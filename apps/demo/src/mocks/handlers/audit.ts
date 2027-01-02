import { HttpResponse, http } from 'msw';
import type { AuditEntry } from '@/utils/audit-helpers';
import { resolveAuditDateRange } from '../../../../../app/store/audit-range';
import { auditEntries } from '../data/audit';

type ExportEntry = AuditEntry & { actorRole?: string; containerIdentityKey?: string };

const AUDIT_EXPORT_MAX_ROWS = 100_000;
const CSV_COLUMNS = [
  'id',
  'timestamp',
  'actor',
  'actorRole',
  'action',
  'containerName',
  'containerIdentityKey',
  'containerImage',
  'fromVersion',
  'toVersion',
  'updateKind',
  'semverDiff',
  'triggerName',
  'status',
  'details',
] as const satisfies readonly (keyof ExportEntry)[];

const AUDIT_IDENTIFIER = /^[a-zA-Z0-9._-]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: actor filters reject control characters
const ACTOR_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function badRequest(error: string) {
  return HttpResponse.json({ error, code: 'bad-request' }, { status: 400 });
}

function parseAuditFilters(params: URLSearchParams) {
  const action = params.get('action');
  const actions = (params.get('actions') ?? '').split(',').filter(Boolean);
  const container = params.get('container');
  const actor = params.get('actor');

  if (params.getAll('action').length > 1 || (action && !AUDIT_IDENTIFIER.test(action))) {
    return badRequest('Invalid action query parameter');
  }
  if (actions.some((entry) => !AUDIT_IDENTIFIER.test(entry))) {
    return badRequest('Invalid actions query parameter');
  }
  if (params.getAll('container').length > 1 || (container && !AUDIT_IDENTIFIER.test(container))) {
    return badRequest('Invalid container query parameter');
  }
  if (
    params.getAll('actor').length > 1 ||
    (actor && (actor.length > 200 || ACTOR_CONTROL_CHARACTER.test(actor)))
  ) {
    return badRequest('Invalid actor query parameter');
  }

  return { actions: action ? [action] : actions, container, actor };
}

function filterAuditEntries(params: URLSearchParams) {
  const filters = parseAuditFilters(params);
  if (filters instanceof HttpResponse) return filters;
  const { actions, container, actor } = filters;
  const { fromMs, toMs, error } = resolveAuditDateRange(
    params.getAll('from').length === 1 ? (params.get('from') ?? undefined) : undefined,
    params.getAll('to').length === 1 ? (params.get('to') ?? undefined) : undefined,
  );
  if (error === 'range') {
    return badRequest('Invalid date range: from must not be after to');
  }
  if (error) {
    return badRequest(`Invalid ${error} query parameter`);
  }

  return auditEntries
    .filter((entry) => {
      if (actions.length && !actions.includes(entry.action)) return false;
      if (container && entry.containerName !== container) return false;
      if (actor && (entry.actor ?? 'system') !== actor) return false;
      const timestamp = Date.parse(entry.timestamp);
      return (
        (fromMs === undefined || timestamp >= fromMs) && (toMs === undefined || timestamp <= toMs)
      );
    })
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

function escapeCsvCell(value: string | undefined): string {
  const text = value ?? '';
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function auditEntriesToCsv(entries: ExportEntry[]): string {
  const rows = [CSV_COLUMNS.join(',')];
  for (const entry of entries) {
    rows.push(CSV_COLUMNS.map((column) => escapeCsvCell(entry[column])).join(','));
  }
  return `${rows.join('\r\n')}\r\n`;
}

export const auditHandlers = [
  http.get('/api/v1/audit', ({ request }) => {
    const params = new URL(request.url).searchParams;
    const limit = Math.min(200, Math.max(1, Number(params.get('limit')) || 50));
    const offset = Math.max(0, Number(params.get('offset')) || 0);
    const filtered = filterAuditEntries(params);
    if (filtered instanceof HttpResponse) {
      return filtered;
    }

    const total = filtered.length;
    const data = filtered.slice(offset, offset + limit);

    return HttpResponse.json({ data, total, limit, offset, hasMore: offset + data.length < total });
  }),
  http.get('/api/v1/audit/export', ({ request }) => {
    const params = new URL(request.url).searchParams;
    const format = params.get('format') ?? 'csv';
    if (format !== 'csv' && format !== 'json') {
      return badRequest('Invalid format query parameter');
    }
    const filtered = filterAuditEntries(params);
    if (filtered instanceof HttpResponse) {
      return filtered;
    }

    const entries = filtered.slice(0, AUDIT_EXPORT_MAX_ROWS);
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const headers = {
      'Content-Disposition': `attachment; filename="drydock-audit-${stamp}.${format}"`,
      'X-Total-Count': String(filtered.length),
      ...(entries.length < filtered.length ? { 'X-Audit-Export-Truncated': 'true' } : {}),
      'X-Content-Type-Options': 'nosniff',
    };

    return format === 'json'
      ? HttpResponse.json(entries, { headers })
      : HttpResponse.text(auditEntriesToCsv(entries), {
          headers: { ...headers, 'Content-Type': 'text/csv; charset=utf-8' },
        });
  }),
];
