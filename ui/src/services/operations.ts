import { readJsonResponse } from '../utils/api';

export type OperationsSummaryRange = '7d' | '30d' | '90d';

export const OPERATIONS_SUMMARY_RANGES: readonly OperationsSummaryRange[] = ['7d', '30d', '90d'];

interface OperationsSummaryCounts {
  applied: number;
  failed: number;
  rolledBack: number;
}

interface OperationsSummaryDay extends OperationsSummaryCounts {
  date: string;
}

export interface OperationsSummary {
  range: OperationsSummaryRange;
  from: string;
  to: string;
  days: OperationsSummaryDay[];
  totals: OperationsSummaryCounts;
}

/** Update outcomes per UTC day (GET /api/v1/operations/summary). */
export async function getOperationsSummary(
  range: OperationsSummaryRange,
): Promise<OperationsSummary> {
  const response = await fetch(`/api/v1/operations/summary?range=${encodeURIComponent(range)}`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch operations summary: ${response.statusText}`);
  }
  return readJsonResponse<OperationsSummary>(response, 'Operations summary API');
}
