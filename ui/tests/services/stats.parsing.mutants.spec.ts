import { getContainerStats, getStatsSummary } from '@/services/stats';

function okJson(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

const validSnapshot = {
  containerId: 'c1',
  cpuPercent: 1,
  memoryUsageBytes: 2,
  memoryLimitBytes: 3,
  memoryPercent: 4,
  networkRxBytes: 5,
  networkTxBytes: 6,
  blockReadBytes: 7,
  blockWriteBytes: 8,
  timestamp: '2026-01-01T00:00:00.000Z',
};

const validRow = {
  id: 'r1',
  name: 'web',
  cpuPercent: 1,
  memoryUsageBytes: 2,
  memoryLimitBytes: 3,
  memoryPercent: 4,
};

const validSummary = {
  timestamp: '2026-01-01T00:00:00.000Z',
  watchedCount: 1,
  avgCpuPercent: 2,
  totalMemoryUsageBytes: 3,
  totalMemoryLimitBytes: 4,
  totalMemoryPercent: 5,
  topCpu: [],
  topMemory: [],
};

describe('stats parsing mutant guards', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('getContainerStats', () => {
    it('skips null and non-object history entries without throwing', async () => {
      vi.mocked(fetch).mockResolvedValue(
        okJson({ data: null, history: [null, 5, 'x', validSnapshot] }),
      );

      const result = await getContainerStats('c1');

      expect(result.history).toStrictEqual([validSnapshot]);
    });

    it('rejects snapshots whose containerId or timestamp is not a string', async () => {
      vi.mocked(fetch).mockResolvedValue(
        okJson({
          data: { ...validSnapshot, containerId: 5 },
          history: [
            { ...validSnapshot, containerId: 5 },
            { ...validSnapshot, timestamp: 123 },
            { ...validSnapshot, containerId: '' },
            { ...validSnapshot, timestamp: '' },
          ],
        }),
      );

      const result = await getContainerStats('c1');

      expect(result.data).toBeNull();
      expect(result.history).toStrictEqual([]);
    });

    it('returns an empty result when the response body is null', async () => {
      vi.mocked(fetch).mockResolvedValue(okJson(null));

      await expect(getContainerStats('c1')).resolves.toStrictEqual({ data: null, history: [] });
    });
  });

  describe('getStatsSummary', () => {
    it('rejects a null data envelope as an invalid response', async () => {
      vi.mocked(fetch).mockResolvedValue(okJson({ data: null }));

      await expect(getStatsSummary()).rejects.toThrow(
        'Failed to get stats summary: invalid response',
      );
    });

    it('rejects a null response body as an invalid response', async () => {
      vi.mocked(fetch).mockResolvedValue(okJson(null));

      await expect(getStatsSummary()).rejects.toThrow(
        'Failed to get stats summary: invalid response',
      );
    });

    it('rejects a summary whose timestamp is not a string', async () => {
      vi.mocked(fetch).mockResolvedValue(okJson({ data: { ...validSummary, timestamp: 123 } }));

      await expect(getStatsSummary()).rejects.toThrow(
        'Failed to get stats summary: invalid response',
      );
    });

    it('skips null, non-object and non-string-keyed rows in the top lists', async () => {
      vi.mocked(fetch).mockResolvedValue(
        okJson({
          data: {
            ...validSummary,
            topCpu: [null, 3, { ...validRow, id: 7 }, { ...validRow, name: 9 }, validRow],
            topMemory: [{ ...validRow, id: '' }, { ...validRow, name: '' }, validRow],
          },
        }),
      );

      const result = await getStatsSummary();

      expect(result.topCpu).toStrictEqual([validRow]);
      expect(result.topMemory).toStrictEqual([validRow]);
    });
  });
});
