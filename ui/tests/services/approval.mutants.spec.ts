import {
  approveApproval,
  bulkDecideApprovals,
  deferApproval,
  getApproval,
  getApprovalSummary,
  listApprovals,
  rejectApproval,
} from '@/services/approval';

describe('approval service mutant guards', () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    ['list', () => listApprovals(), 'Approvals API'],
    ['summary', () => getApprovalSummary(), 'Approvals summary API'],
    ['detail', () => getApproval('approval-1'), 'Approval detail API'],
    ['approve', () => approveApproval('approval-1'), 'Approve approval API'],
    ['reject', () => rejectApproval('approval-1'), 'Reject approval API'],
    ['defer', () => deferApproval('approval-1'), 'Defer approval API'],
    ['bulk', () => bulkDecideApprovals(['approval-1'], 'reject'), 'Bulk approval API'],
  ])(
    'names the %s endpoint when a success body is not valid JSON',
    async (_name, request, context) => {
      vi.mocked(global.fetch).mockResolvedValue(
        new Response('{broken', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(request()).rejects.toThrow(`${context} returned invalid JSON.`);
    },
  );

  describe('bulkDecideApprovals chunking', () => {
    it('does not call the server for an empty selection', async () => {
      const result = await bulkDecideApprovals([], 'reject');

      expect(global.fetch).not.toHaveBeenCalled();
      expect(result).toEqual({ accepted: [], rejected: [] });
    });

    it('sends exactly one call for a selection of exactly 200 ids', async () => {
      const ids = Array.from({ length: 200 }, (_value, index) => `id-${index}`);
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(JSON.stringify({ accepted: [], rejected: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await bulkDecideApprovals(ids, 'reject');

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const init = vi.mocked(global.fetch).mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string).ids).toHaveLength(200);
    });

    it('only sends the bulk-approve confirmation header for approvals', async () => {
      vi.mocked(global.fetch).mockImplementation(
        async () =>
          new Response(JSON.stringify({ accepted: [], rejected: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );

      await bulkDecideApprovals(['a'], 'reject');
      await bulkDecideApprovals(['a'], 'approve');

      const rejectHeaders = (vi.mocked(global.fetch).mock.calls[0][1] as RequestInit)
        .headers as Record<string, string>;
      const approveHeaders = (vi.mocked(global.fetch).mock.calls[1][1] as RequestInit)
        .headers as Record<string, string>;
      expect(rejectHeaders).toEqual({ 'Content-Type': 'application/json' });
      expect(approveHeaders).toEqual({
        'Content-Type': 'application/json',
        'X-DD-Confirm-Action': 'approvals-bulk-approve',
      });
    });
  });
});
