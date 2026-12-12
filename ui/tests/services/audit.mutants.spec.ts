import { getAuditLog } from '@/services/audit';

function requestedQuery() {
  const url = vi.mocked(fetch).mock.calls[0][0] as string;
  return new URL(url, 'http://localhost').searchParams;
}

describe('audit service mutant guards', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [], total: 0 }) }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, '25' as unknown as number])(
    'falls back to the default limit for %s',
    async (limit) => {
      await getAuditLog({ limit });

      expect(requestedQuery().get('limit')).toBe('50');
    },
  );

  it('sends the default limit and no offset when neither is given', async () => {
    await getAuditLog();

    const query = requestedQuery();
    expect(query.get('limit')).toBe('50');
    expect(query.has('offset')).toBe(false);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'ignores a non-finite offset %s and uses the page instead',
    async (offset) => {
      await getAuditLog({ offset, page: 3, limit: 10 });

      expect(requestedQuery().get('offset')).toBe('20');
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'sends no offset for a non-finite page %s',
    async (page) => {
      await getAuditLog({ page });

      expect(requestedQuery().has('offset')).toBe(false);
    },
  );

  it('ignores a non-numeric offset and page', async () => {
    await getAuditLog({ offset: '5' as unknown as number, page: '2' as unknown as number });

    expect(requestedQuery().has('offset')).toBe(false);
  });

  it('prefers a finite offset over the page', async () => {
    await getAuditLog({ offset: 7, page: 3, limit: 10 });

    expect(requestedQuery().get('offset')).toBe('7');
  });
});
