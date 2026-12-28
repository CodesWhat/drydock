import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { useBuildDetail } from '@/composables/useBuildDetail';
import { BuildApiError, getBuild, getBuildLog } from '@/services/builds';
import { FakeStream, makeBuild, makeLine, makeStep } from '../helpers/builds';

const streams = vi.hoisted(() => [] as any[]);

vi.mock('@/stores/eventStream', () => ({
  createManagedEventSource: (url: string) => {
    const stream = new FakeStream(url);
    streams.push(stream);
    return stream;
  },
}));

vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  getBuild: vi.fn(),
  getBuildLog: vi.fn(),
}));

const running = () =>
  makeBuild({ status: 'running', finishedAt: null, steps: [makeStep({ state: 'running' })] });

async function setup() {
  let detail!: ReturnType<typeof useBuildDetail>;
  const wrapper = mount(
    defineComponent({
      setup() {
        detail = useBuildDetail('b1');
        return () => null;
      },
    }),
  );
  await flushPromises();
  return { detail, wrapper };
}

describe('useBuildDetail', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    streams.length = 0;
    vi.mocked(getBuild).mockReset().mockResolvedValue(running());
    vi.mocked(getBuildLog)
      .mockReset()
      .mockResolvedValue({ data: [makeLine(1)], truncated: false });
  });
  afterEach(() => vi.useRealTimers());

  it('does not stream a finished build', async () => {
    vi.mocked(getBuild).mockResolvedValue(makeBuild());
    const { detail } = await setup();
    expect(detail.loading.value).toBe(false);
    expect(detail.lines.value).toHaveLength(1);
    expect(streams).toHaveLength(0);
  });

  it('follows output, steps and status from the cursor', async () => {
    const { detail } = await setup();
    const stream = streams[0];
    expect(stream.url).toBe('/api/v1/builds/b1/log/stream?cursor=5');
    stream.emit('log', makeLine(1));
    stream.emit('log', makeLine(6));
    expect(detail.lines.value.map((line) => line.seq)).toEqual([1, 6]);
    stream.emit('step', makeStep({ state: 'done' }));
    stream.emit('step', makeStep({ id: 's2' }));
    expect(detail.build.value?.steps.map((step) => [step.id, step.state])).toEqual([
      ['s1', 'done'],
      ['s2', 'done'],
    ]);
    stream.emit('status', { kind: 'push', id: 'p', status: 'running' });
    expect(detail.build.value?.status).toBe('running');
    stream.emit('status', { kind: 'build', id: 'b1', status: 'cancelling' });
    expect(detail.build.value?.status).toBe('cancelling');
  });

  it('updates an existing step and preserves other steps', async () => {
    vi.mocked(getBuild).mockResolvedValue(
      makeBuild({
        status: 'running',
        steps: [makeStep({ state: 'running' }), makeStep({ id: 's2', state: 'pending' })],
      }),
    );
    vi.mocked(getBuildLog).mockResolvedValue({ data: [], truncated: false });
    const { detail, wrapper } = await setup();
    const stream = streams[0];
    stream.emit('log', makeLine(1));
    stream.emit('step', makeStep({ state: 'done' }));
    expect(detail.lines.value.map(({ seq }) => seq)).toEqual([1]);
    expect(detail.build.value?.steps.map(({ state }) => state)).toEqual(['done', 'pending']);
    stream.emit('gap');
    expect(detail.connected.value).toBe(false);
    wrapper.unmount();
  });

  it('reloads and closes when the operation ends', async () => {
    const { detail } = await setup();
    vi.mocked(getBuild).mockResolvedValue(makeBuild());
    streams[0].emit('end', { kind: 'build', id: 'b1', status: 'succeeded' });
    await flushPromises();
    expect(streams[0].closed).toBe(true);
    expect(detail.build.value?.status).toBe('succeeded');
  });

  it('starts over on reset', async () => {
    await setup();
    streams[0].emit('reset');
    await flushPromises();
    expect(streams[0].closed).toBe(true);
    expect(streams).toHaveLength(2);
  });

  it('freezes the clock while the connection is lost', async () => {
    const { detail } = await setup();
    streams[0].onerror();
    const frozen = detail.now.value;
    vi.advanceTimersByTime(3000);
    expect(detail.connected.value).toBe(false);
    expect(detail.now.value).toBe(frozen);
    streams[0].onopen();
    vi.advanceTimersByTime(1000);
    expect(detail.connected.value).toBe(true);
    expect(detail.now.value).toBeGreaterThan(frozen);
  });

  it('reloads later when the browser gives up on the stream', async () => {
    await setup();
    streams[0].readyState = 2;
    streams[0].onerror();
    await vi.advanceTimersByTimeAsync(5000);
    expect(streams).toHaveLength(2);
  });

  it('keeps streaming while a push runs', async () => {
    vi.mocked(getBuild).mockResolvedValue(makeBuild({ pushes: [{ status: 'running' } as never] }));
    await setup();
    expect(streams).toHaveLength(1);
  });

  it('reports a missing build and a failed load', async () => {
    vi.mocked(getBuild).mockRejectedValue(new BuildApiError('Build not found', 404, '', {}));
    const { detail } = await setup();
    expect(detail.error.value).toBe('Build not found');
    expect(detail.missing.value).toBe(true);
  });

  it('keeps what it has when a reload fails, and tries again', async () => {
    const { detail } = await setup();
    vi.mocked(getBuild).mockRejectedValueOnce(new Error('down'));
    streams[0].emit('reset');
    await flushPromises();
    expect(detail.build.value).not.toBeNull();
    expect(detail.connected.value).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(detail.connected.value).toBe(true);
  });

  it('ignores a rejected snapshot after unmount', async () => {
    let reject!: (reason: Error) => void;
    vi.mocked(getBuild).mockImplementation(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const { wrapper, detail } = await setup();
    wrapper.unmount();
    reject(new Error('late error'));
    await flushPromises();
    expect(detail.error.value).toBe('');
  });

  it('shows removed build records and recovers if retry can read them', async () => {
    const { detail, wrapper } = await setup();
    vi.mocked(getBuild).mockRejectedValueOnce(new BuildApiError('Build not found', 404, '', {}));
    await detail.reload();
    expect(detail.missing.value).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(getBuild).toHaveBeenCalledTimes(2);
    await detail.reload();
    expect(detail.missing.value).toBe(false);
    expect(detail.error.value).toBe('');
    wrapper.unmount();
  });

  it('closes on unmount and ignores a late answer', async () => {
    const { wrapper, detail } = await setup();
    let answer!: (value: ReturnType<typeof running>) => void;
    vi.mocked(getBuild).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    void detail.reload();
    wrapper.unmount();
    answer(running());
    await flushPromises();
    expect(streams[0].closed).toBe(true);
    expect(streams).toHaveLength(1);
  });
});
