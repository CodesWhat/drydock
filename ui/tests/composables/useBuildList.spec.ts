import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { useBuildList } from '@/composables/useBuildList';
import { getBuild, listAllBuilds } from '@/services/builds';
import { makeBuild, makeStep, makeSummary } from '../helpers/builds';

vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  getBuild: vi.fn(),
  listAllBuilds: vi.fn(),
}));

async function setup() {
  let list!: ReturnType<typeof useBuildList>;
  const wrapper = mount(
    defineComponent({
      setup() {
        list = useBuildList();
        return () => null;
      },
    }),
  );
  await flushPromises();
  return { list, wrapper };
}

describe('useBuildList', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(listAllBuilds).mockReset().mockResolvedValue([makeSummary()]);
    vi.mocked(getBuild)
      .mockReset()
      .mockResolvedValue(makeBuild({ steps: [makeStep({ state: 'running' })] }));
  });
  afterEach(() => vi.useRealTimers());

  it('loads once and does not poll when nothing runs', async () => {
    const { list } = await setup();
    expect(list.loading.value).toBe(false);
    expect(list.builds.value).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listAllBuilds).toHaveBeenCalledTimes(1);
  });

  it('polls with step progress while a build runs', async () => {
    vi.mocked(listAllBuilds).mockResolvedValue([makeSummary({ status: 'running' })]);
    const { list, wrapper } = await setup();
    expect(list.progress.value.b1).toEqual({ current: 1, total: 1 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(listAllBuilds).toHaveBeenCalledTimes(2);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listAllBuilds).toHaveBeenCalledTimes(2);
  });

  it('keeps rows and retries when a refresh fails', async () => {
    const { list } = await setup();
    vi.mocked(listAllBuilds).mockRejectedValueOnce(new Error('down'));
    await list.refresh();
    expect(list.error.value).toBe('down');
    expect(list.builds.value).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list.error.value).toBe('');
  });

  it('copes with a running build that cannot be read, and with an empty step list', async () => {
    vi.mocked(listAllBuilds).mockResolvedValue([
      makeSummary({ status: 'running' }),
      makeSummary({ id: 'b2', status: 'running' }),
    ]);
    vi.mocked(getBuild)
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValue(makeBuild({ steps: [] }));
    const { list } = await setup();
    expect(list.progress.value).toEqual({});
  });

  it('does not retry a failed refresh after unmount', async () => {
    let reject!: (reason: Error) => void;
    vi.mocked(listAllBuilds).mockImplementation(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const { wrapper } = await setup();
    wrapper.unmount();
    reject(new Error('late error'));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listAllBuilds).toHaveBeenCalledTimes(1);
  });

  it('ignores an answer that arrives after unmount', async () => {
    let answer!: (value: never[]) => void;
    vi.mocked(listAllBuilds).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { list, wrapper } = await setup();
    wrapper.unmount();
    answer([]);
    await flushPromises();
    expect(list.loading.value).toBe(true);
  });
});
