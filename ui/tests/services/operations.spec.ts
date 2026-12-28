import { getOperationsSummary } from '@/services/operations';

describe('operations service', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('calls GET /api/v1/operations/summary with the range', async () => {
    const payload = { range: '7d', days: [], totals: { applied: 0, failed: 0, rolledBack: 0 } };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve(payload),
    });

    const result = await getOperationsSummary('7d');

    expect(global.fetch).toHaveBeenCalledWith('/api/v1/operations/summary?range=7d', {
      credentials: 'include',
    });
    expect(result).toEqual(payload);
  });

  it('throws when the response is not ok', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, statusText: 'Bad Request' });

    await expect(getOperationsSummary('30d')).rejects.toThrow('Bad Request');
  });
});
