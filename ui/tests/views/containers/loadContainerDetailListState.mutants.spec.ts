import { ref } from 'vue';
import { loadContainerDetailListState } from '@/views/containers/loadContainerDetailListState';

describe('loadContainerDetailListState mutants', () => {
  it('reports loading while the loader is in flight and clears it afterwards', async () => {
    const loading = ref(false);
    const seenLoading: boolean[] = [];

    await loadContainerDetailListState({
      containerId: 'c1',
      loading,
      error: ref<string | null>(null),
      value: ref<Record<string, unknown>[]>([]),
      loader: async () => {
        seenLoading.push(loading.value);
        return [{ id: 1 }];
      },
      failureMessage: 'failed',
    });

    expect(seenLoading).toEqual([true]);
    expect(loading.value).toBe(false);
  });
});
