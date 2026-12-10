import {
  connectContainerStatsStream,
  connectStatsSummaryStream,
  getContainerStats,
  getStatsSummary,
} from '@/services/stats';

interface MockEventSource {
  addEventListener: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  onerror: ((event: Event) => void) | null;
  emit: (event: string, payload?: unknown) => void;
}

const validSnapshot = {
  containerId: 'c1',
  cpuPercent: 12,
  memoryUsageBytes: 100,
  memoryLimitBytes: 200,
  memoryPercent: 50,
  networkRxBytes: 10,
  networkTxBytes: 11,
  blockReadBytes: 12,
  blockWriteBytes: 13,
  timestamp: '2026-03-14T10:00:00.000Z',
};

const validRow = {
  id: 'c1',
  name: 'web',
  cpuPercent: 15,
  memoryUsageBytes: 200,
  memoryLimitBytes: 512,
  memoryPercent: 39,
};

const validSummary = {
  timestamp: '2026-04-30T10:00:00.000Z',
  watchedCount: 3,
  avgCpuPercent: 25,
  totalMemoryUsageBytes: 512,
  totalMemoryLimitBytes: 1024,
  totalMemoryPercent: 50,
  topCpu: [validRow],
  topMemory: [validRow],
};

describe('stats service mutant pins', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const respond = (payload: unknown) =>
    mockFetch.mockResolvedValue({ ok: true, json: async () => payload });

  describe('getContainerStats', () => {
    it('omits the status text suffix when the response has none', async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: '' });

      await expect(getContainerStats('c1')).rejects.toThrow(
        new Error('Failed to load container stats (c1) (HTTP 500)'),
      );
    });

    it('encodes the container id in the URL', async () => {
      respond({ data: null, history: [] });

      await getContainerStats('a/b c');

      expect(mockFetch).toHaveBeenCalledWith('/api/v1/containers/a%2Fb%20c/stats', {
        credentials: 'include',
      });
    });

    it('drops null and primitive history entries without throwing', async () => {
      respond({ data: validSnapshot, history: [null, undefined, 0, 'x', 5, true, validSnapshot] });

      const result = await getContainerStats('c1');

      expect(result.history).toEqual([validSnapshot]);
    });

    it('treats a null payload as an empty envelope', async () => {
      respond(null);

      await expect(getContainerStats('c1')).resolves.toEqual({ data: null, history: [] });
    });
  });

  describe('getStatsSummary', () => {
    it('treats a null payload as an empty envelope and reports an invalid response', async () => {
      respond(null);

      await expect(getStatsSummary()).rejects.toThrow(
        'Failed to get stats summary: invalid response',
      );
    });

    it('rejects a summary without a timestamp even when every number is valid', async () => {
      const { timestamp: _timestamp, ...withoutTimestamp } = validSummary;
      respond({ data: withoutTimestamp });
      await expect(getStatsSummary()).rejects.toThrow(
        'Failed to get stats summary: invalid response',
      );

      respond({ data: { ...validSummary, timestamp: '' } });
      await expect(getStatsSummary()).rejects.toThrow(
        'Failed to get stats summary: invalid response',
      );
    });

    it('drops rows missing an id or a name even when their numbers are valid', async () => {
      const { id: _id, ...withoutId } = validRow;
      const { name: _name, ...withoutName } = validRow;
      respond({
        data: {
          ...validSummary,
          topCpu: [
            withoutId,
            withoutName,
            { ...validRow, id: '' },
            { ...validRow, name: '' },
            { ...validRow, id: 'ok', name: 'ok' },
          ],
          topMemory: [null, 7, withoutId],
        },
      });

      const result = await getStatsSummary();

      expect(result.topCpu).toEqual([{ ...validRow, id: 'ok', name: 'ok' }]);
      expect(result.topMemory).toEqual([]);
    });
  });

  describe('streams', () => {
    let eventSources: MockEventSource[];
    let EventSourceMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers();
      eventSources = [];
      EventSourceMock = vi.fn(function (this: unknown, _url: string) {
        const listeners: Record<string, (payload?: unknown) => void> = {};
        const source: MockEventSource = {
          addEventListener: vi.fn((event: string, handler: (payload?: unknown) => void) => {
            listeners[event] = handler;
          }),
          close: vi.fn(),
          onerror: null,
          emit(event: string, payload?: unknown) {
            listeners[event]?.(payload);
          },
        };
        eventSources.push(source);
        return source;
      });
      vi.stubGlobal('EventSource', EventSourceMock);
    });

    const connectors = [
      ['container stats', () => connectContainerStatsStream('c1', {}, { reconnectDelayMs: 1000 })],
      ['stats summary', () => connectStatsSummaryStream({}, { reconnectDelayMs: 1000 })],
    ] as const;

    describe.each(connectors)('%s stream lifecycle', (_name, connect) => {
      it('reports paused after disconnect and never reconnects on resume', () => {
        const controller = connect();

        controller.disconnect();

        expect(controller.isPaused()).toBe(true);
        controller.resume();
        expect(EventSourceMock).toHaveBeenCalledTimes(1);
        expect(controller.isPaused()).toBe(true);
      });

      it('ignores a second disconnect', () => {
        const controller = connect();

        controller.disconnect();
        controller.disconnect();

        expect(eventSources[0].close).toHaveBeenCalledTimes(1);
      });

      it('only clears a reconnect timer when one is pending', () => {
        const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
        const controller = connect();

        controller.pause();
        expect(clearSpy).not.toHaveBeenCalled();

        controller.resume();
        eventSources[1].onerror?.(new Event('error'));
        controller.pause();
        expect(clearSpy).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(5000);
        expect(EventSourceMock).toHaveBeenCalledTimes(2);
      });

      it('closes the failed source before scheduling its replacement', () => {
        const controller = connect();

        eventSources[0].onerror?.(new Event('error'));
        expect(eventSources[0].close).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(1000);
        expect(EventSourceMock).toHaveBeenCalledTimes(2);

        controller.disconnect();
      });
    });

    it('delivers valid container snapshots when no snapshot handler is given', () => {
      const controller = connectContainerStatsStream('c1');

      expect(() =>
        eventSources[0].emit('dd:container-stats', { data: JSON.stringify(validSnapshot) }),
      ).not.toThrow();

      controller.disconnect();
    });

    it('ignores container snapshot events with an empty containerId or timestamp', () => {
      const onSnapshot = vi.fn();
      const controller = connectContainerStatsStream('c1', { onSnapshot });

      eventSources[0].emit('dd:container-stats', {
        data: JSON.stringify({ ...validSnapshot, containerId: '' }),
      });
      eventSources[0].emit('dd:container-stats', {
        data: JSON.stringify({ ...validSnapshot, timestamp: '' }),
      });
      eventSources[0].emit('dd:container-stats', { data: 'null' });
      expect(onSnapshot).not.toHaveBeenCalled();

      eventSources[0].emit('dd:container-stats', { data: JSON.stringify(validSnapshot) });
      expect(onSnapshot).toHaveBeenCalledWith(validSnapshot);

      controller.disconnect();
    });

    it('ignores summary events that are not an object or lack a timestamp', () => {
      const onSummary = vi.fn();
      const controller = connectStatsSummaryStream({ onSummary });
      const { timestamp: _timestamp, ...withoutTimestamp } = validSummary;

      eventSources[0].emit('dd:stats-summary', { data: 'null' });
      eventSources[0].emit('dd:stats-summary', { data: JSON.stringify(withoutTimestamp) });
      eventSources[0].emit('dd:stats-summary', {
        data: JSON.stringify({ ...validSummary, timestamp: '' }),
      });
      expect(onSummary).not.toHaveBeenCalled();

      eventSources[0].emit('dd:stats-summary', { data: JSON.stringify(validSummary) });
      expect(onSummary).toHaveBeenCalledWith(validSummary);

      controller.disconnect();
    });
  });
});
