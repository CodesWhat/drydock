import type { TranslateFn } from '../types/i18n';
import { formatRollbackReason } from '../views/containers/useContainerBackups';

const MAX_RAW_ERROR_LENGTH = 120;

/**
 * Resolve a user-facing reason string from the SSE/operation-row signals,
 * preferring (in order):
 *   1. A summariser-matched friendly label from the raw error.
 *   2. The canonical machine `rollbackReason` humanised (e.g.
 *      `health_gate_failed` → "health gate failed").
 *   3. The raw error itself if it's short and plausible.
 *   4. undefined — caller falls back to the generic toast/banner copy.
 *
 * Use this everywhere a rolled-back / failed event needs to surface "why" to
 * the operator. Single source of truth for the resolution order so the toast,
 * the row banner, and the detail pane never disagree.
 */
export function resolveUpdateFailureReason(
  args: {
    lastError?: string;
    rollbackReason?: string;
  },
  t?: TranslateFn,
): string | undefined {
  const summarised = summariseUpdateError(args.lastError, t);
  if (summarised) {
    return summarised;
  }
  if (typeof args.rollbackReason === 'string' && args.rollbackReason.trim() !== '') {
    return formatRollbackReason(args.rollbackReason, t);
  }
  if (
    typeof args.lastError === 'string' &&
    args.lastError.trim() !== '' &&
    args.lastError.length <= MAX_RAW_ERROR_LENGTH
  ) {
    // Defense in depth: strip HTML angle brackets so a malformed/malicious
    // server-side error string can't sneak markup into a future i18n key
    // that uses v-html. Vue i18n escapes by default today; this protects
    // any future key that does not.
    const stripped = args.lastError.replace(/[<>]/g, '');
    return stripped.trim() === '' ? undefined : stripped;
  }
  return undefined;
}

const registryErrors = [
  {
    matches: ['rate limit', 'toomanyrequests'],
    key: 'common.errorSummary.rateLimitHit',
    fallback: 'Registry rate limit hit',
  },
  {
    matches: ['http code 403', 'denied', 'forbidden'],
    key: 'common.errorSummary.accessDenied',
    fallback: 'Registry access denied',
  },
  {
    matches: ['manifest unknown', 'no such image', 'http code 404'],
    key: 'common.errorSummary.imageNotFound',
    fallback: 'Image not found',
  },
  {
    matches: ['http code 401', 'unauthorized', 'invalid_token', 'authentication required'],
    key: 'common.errorSummary.authFailed',
    fallback: 'Registry authentication failed',
  },
  {
    matches: ['econnrefused', 'econnreset', 'etimedout', 'enotfound', 'socket hang up'],
    key: 'common.errorSummary.unreachable',
    fallback: 'Registry unreachable',
  },
] as const;

/**
 * Map a raw update-failure error string from the backend to a short,
 * user-facing reason label. Returns `undefined` when the error doesn't match
 * any known pattern — callers should fall back to the generic "Update failed"
 * text in that case.
 *
 * The full error string is kept available separately (operation row's
 * `lastError`) for tooltips and detail panes.
 *
 * When `t` is provided, all returned strings are run through the i18n
 * translate function so they render in the active locale.
 */
export function summariseUpdateError(
  error: string | undefined,
  t?: TranslateFn,
): string | undefined {
  if (!error) {
    return undefined;
  }
  const lower = error.toLowerCase();

  for (const { matches, key, fallback } of registryErrors) {
    if (matches.some((part) => lower.includes(part))) return t ? t(key) : fallback;
  }
  if (error === 'Cancelled by operator') {
    return t ? t('common.errorSummary.cancelled') : 'Cancelled';
  }
  if (lower.includes('security scan blocked')) {
    return t ? t('common.errorSummary.securityBlocked') : 'Blocked by security scan';
  }
  if (lower.includes('signature verification') || lower.includes('cosign')) {
    return t ? t('common.errorSummary.signatureFailed') : 'Signature verification failed';
  }
  return undefined;
}
