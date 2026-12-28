import { connectGpuStream, type GpuView, getGpus } from '@/services/gpu';
import { createManagedEventSource } from '@/stores/eventStream';

vi.mock('@/stores/eventStream', () => ({ createManagedEventSource: vi.fn() }));

const view: GpuView = { data: [], sources: [], unmatched: [], historyVersion: 0 };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('GPU service', () => {
  it('gets the selected history range with cancellation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(view));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    await expect(getGpus('24h', signal)).resolves.toEqual(view);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/gpus?range=24h', {
      credentials: 'include',
      signal,
    });
  });

  it.each([
    new Response('{}', { status: 503 }),
    ...[
      null,
      {},
      { ...view, data: null },
      { ...view, sources: null },
      { ...view, unmatched: null },
      { ...view, historyVersion: '1' },
    ].map((payload) => Response.json(payload)),
  ])('rejects an unavailable service or malformed response', async (response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(getGpus('1h', new AbortController().signal)).rejects.toThrow(/GPU readings/);
  });

  it('delivers valid snapshots and closes the stream on cleanup', () => {
    const source = Object.assign(new EventTarget(), { close: vi.fn() });
    vi.mocked(createManagedEventSource).mockReturnValue(source as unknown as EventSource);
    const update = vi.fn();
    const close = connectGpuStream(update);
    expect(createManagedEventSource).toHaveBeenCalledWith('/api/v1/gpus/stream');
    for (const data of [null, '', '{}', JSON.stringify(view)]) {
      source.dispatchEvent(new MessageEvent('dd:gpus', { data }));
    }
    expect(update).toHaveBeenCalledExactlyOnceWith(view);
    close();
    expect(source.close).toHaveBeenCalledOnce();
  });
});
