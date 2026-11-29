import { i18n } from '../boot/i18n';
import { readJsonResponse } from '../utils/api';
import { ApiError } from '../utils/error';

export type PortwingEnrollmentStatus = 'pending' | 'consumed' | 'expired' | 'revoked';

/** A single-use edge enrollment code. Only a digest is stored, so no secret is ever listed. */
export interface PortwingEnrollmentCode {
  codeId: string;
  label: string;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  status: PortwingEnrollmentStatus;
  revokedAt?: string;
  consumedAt?: string;
  consumedKeyId?: string;
  consumedAgentName?: string;
}

/** What minting returns: the record plus the plaintext code, which is shown once. */
export interface MintedPortwingEnrollmentCode extends PortwingEnrollmentCode {
  code: string;
}

const BASE_PATH = '/api/v1/portwing/enrollment-codes';

async function throwForResponse(response: Response, fallback: string): Promise<never> {
  if (response.status === 401 || response.status === 403) {
    throw new ApiError(i18n.global.t('agentsView.enrollment.forbidden'), response.status);
  }
  const payload = await response.json().catch(() => null);
  const message =
    payload &&
    typeof payload === 'object' &&
    typeof (payload as { error?: unknown }).error === 'string' &&
    (payload as { error: string }).error.trim()
      ? (payload as { error: string }).error
      : `${fallback} (HTTP ${response.status})`;
  throw new ApiError(message, response.status);
}

export async function listPortwingEnrollmentCodes(): Promise<PortwingEnrollmentCode[]> {
  const response = await fetch(BASE_PATH, { credentials: 'include' });
  if (!response.ok) {
    return throwForResponse(response, i18n.global.t('agentsView.enrollment.loadError'));
  }
  const payload = await readJsonResponse<unknown>(response, 'Portwing enrollment codes');
  return Array.isArray(payload) ? (payload as PortwingEnrollmentCode[]) : [];
}

export async function mintPortwingEnrollmentCode(input: {
  label: string;
  expiresInHours: number;
}): Promise<MintedPortwingEnrollmentCode> {
  const response = await fetch(BASE_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    return throwForResponse(response, i18n.global.t('agentsView.enrollment.errors.mint'));
  }
  return readJsonResponse(response, 'Portwing enrollment codes');
}

export async function revokePortwingEnrollmentCode(codeId: string): Promise<void> {
  const response = await fetch(`${BASE_PATH}/${encodeURIComponent(codeId)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!response.ok) {
    return throwForResponse(response, i18n.global.t('agentsView.enrollment.errors.revoke'));
  }
}
