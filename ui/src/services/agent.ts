import { i18n } from '../boot/i18n';
import type { ApiAgent, ApiAgentIdentity } from '../types/api';
import { extractCollectionData, readJsonResponse } from '../utils/api';
import { ApiError } from '../utils/error';
import { withLastKnown } from './last-known';

const BASE_URL = '/api/v1/agents';

export async function getAgentRoster(): Promise<ApiAgentIdentity[]> {
  const response = await fetch(`${BASE_URL}/roster`, { credentials: 'include' });
  if (!response.ok) throw new Error(`Failed to get agent roster: ${response.status}`);
  const payload = await readJsonResponse(response);
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('data' in payload) ||
    !Array.isArray(payload.data)
  ) {
    throw new Error('Invalid agent roster response');
  }
  return payload.data.map((item: unknown) => {
    if (
      !item ||
      typeof item !== 'object' ||
      !('name' in item) ||
      typeof item.name !== 'string' ||
      item.name.length === 0
    ) {
      throw new Error('Invalid agent roster response');
    }
    return { name: item.name };
  });
}

export async function getAgents(): Promise<ApiAgent[]> {
  return withLastKnown('agents', async () => {
    const response = await fetch(BASE_URL, { credentials: 'include' });
    if (!response.ok) {
      throw new Error(
        `${i18n.global.t('agentsView.list.loadError')} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
      );
    }
    const payload = await readJsonResponse(response);
    return extractCollectionData<ApiAgent>(payload);
  });
}

export interface AudiencePinClearResult {
  /** False when the agent had no pin to clear. */
  cleared: boolean;
  previous?: string;
  audience?: string;
}

/** Forget the pinned Portwing agent ID so the controller rediscovers it. */
export async function clearAgentAudiencePin(name: string): Promise<AudiencePinClearResult> {
  const response = await fetch(`${BASE_URL}/${encodeURIComponent(name)}/audience-pin`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(i18n.global.t('agentsView.detail.signing.forbidden'), response.status);
    }
    const payload = await response.json().catch(() => null);
    const serverMessage =
      payload &&
      typeof payload === 'object' &&
      typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error.trim()
        : '';
    throw new ApiError(
      serverMessage ||
        `${i18n.global.t('agentsView.detail.signing.clearError')} (HTTP ${response.status})`,
      response.status,
    );
  }
  return readJsonResponse<AudiencePinClearResult>(response, 'Agent audience pin');
}
