import { flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { i18n } from '@/boot/i18n';
import { resetPreferences } from '@/preferences/store';
import { ROUTES } from '@/router/routes';
import { getAllWatchers, getWatcher } from '@/services/watcher';
import WatchersView from '@/views/WatchersView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

const { mockRouterPush } = vi.hoisted(() => ({ mockRouterPush: vi.fn() }));

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: mockRouterPush, replace: vi.fn() }),
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({ isMobile: { value: false } }),
}));

vi.mock('@/services/watcher', () => ({
  getAllWatchers: vi.fn(),
  getWatcher: vi.fn(),
}));

const mockGetAllWatchers = getAllWatchers as ReturnType<typeof vi.fn>;
const mockGetWatcher = getWatcher as ReturnType<typeof vi.fn>;
const mountedWrappers: Array<{ unmount: () => void }> = [];

/**
 * Table stub that renders each cell and card slot three times: for the real row, for a
 * paused copy and for a copy with an unknown status, since the list only ever yields
 * "watching" rows.
 */
const statusTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey', 'hiddenColumnKeys'],
  emits: ['row-click'],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0">
      <article v-for="row in rows" :key="row.id" class="row" :data-row-id="row.id">
        <button class="open" @click="$emit('row-click', row)">open</button>
        <div
          v-for="variant in ['watching', 'paused', 'mystery']"
          :key="variant"
          :class="'variant-' + variant">
          <div class="cell-name"><slot name="cell-name" :row="{ ...row, status: variant }" /></div>
          <div class="cell-status"><slot name="cell-status" :row="{ ...row, status: variant }" /></div>
          <div class="card"><slot name="card" :row="{ ...row, status: variant }" /></div>
        </div>
      </article>
    </div>
  `,
});

const editorStub = defineComponent({
  props: ['watcher'],
  emits: ['saved'],
  template: '<div class="editor-stub" />',
});

async function mountView() {
  const wrapper = mountWithPlugins(WatchersView, {
    global: {
      stubs: { ...dataViewStubs, DataTable: statusTableStub, WatcherScheduleEditor: editorStub },
    },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

async function clickViewContainers(wrapper: Awaited<ReturnType<typeof mountView>>) {
  const label = i18n.global.t('watchersView.detail.viewContainers');
  const button = wrapper
    .get('.detail-content')
    .findAll('button')
    .find((candidate) => candidate.text().includes(label));
  expect(button).toBeDefined();
  await button!.trigger('click');
}

function makeWatcher(overrides: Record<string, unknown> = {}) {
  return {
    id: 'docker.local',
    name: 'local',
    type: 'docker',
    configuration: { cron: '0 6 * * *' },
    metadata: { containers: { total: 3 } },
    ...overrides,
  };
}

describe('WatchersView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockGetAllWatchers.mockResolvedValue([makeWatcher()]);
    mockGetWatcher.mockResolvedValue(makeWatcher());
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
  });

  describe('watcher mapping', () => {
    it('defaults a missing configuration, a null cron and a non-numeric container total', async () => {
      mockGetAllWatchers.mockResolvedValue([
        makeWatcher({
          id: 'docker.bare',
          name: 'bare',
          configuration: undefined,
          metadata: { containers: { total: 'many' } },
        }),
        makeWatcher({
          id: 'docker.nocron',
          name: 'nocron',
          configuration: { cron: null },
          metadata: undefined,
        }),
      ]);
      const wrapper = await mountView();

      const rows = wrapper.findComponent(statusTableStub).props('rows') as Array<
        Record<string, unknown>
      >;
      expect(rows.map((row) => [row.name, row.cron, row.containers])).toEqual([
        ['bare', '', 0],
        ['nocron', '', 0],
      ]);
    });
  });

  describe('status rendering', () => {
    it('labels watching rows as watching and any other status as paused in cells and cards', async () => {
      const wrapper = await mountView();
      const watching = i18n.global.t('watchersView.status.watching');
      const paused = i18n.global.t('watchersView.status.paused');

      expect(wrapper.get('.variant-watching .cell-status').text()).toBe(watching);
      expect(wrapper.get('.variant-paused .cell-status').text()).toBe(paused);
      expect(wrapper.get('.variant-mystery .cell-status').text()).toBe(paused);
      expect(wrapper.get('.variant-watching .card').text()).toContain(watching);
      expect(wrapper.get('.variant-paused .card').text()).toContain(paused);
      expect(wrapper.get('.variant-mystery .card').text()).toContain(paused);
      expect(wrapper.get('.variant-mystery .cell-name').text()).toContain('local');
    });
  });

  describe('detail panel', () => {
    it('keeps the detail panel open when the panel emits open', async () => {
      const wrapper = await mountView();
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');

      wrapper.findComponent(dataViewStubs.DetailPanel).vm.$emit('update:open', true);
      await flushPromises();

      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');
    });

    it.each([
      ['local', 'Local'],
      ['docker-edge', 'Docker-edge'],
      ['', ''],
    ])(
      'opens the containers list filtered by the %j watcher server name',
      async (name, expected) => {
        mockGetAllWatchers.mockResolvedValue([makeWatcher({ name })]);
        mockGetWatcher.mockResolvedValue(makeWatcher({ name }));
        const wrapper = await mountView();
        await wrapper.get('.open').trigger('click');
        await flushPromises();

        await clickViewContainers(wrapper);

        expect(mockRouterPush).toHaveBeenCalledWith({
          path: ROUTES.CONTAINERS,
          query: { filterServer: expected },
        });
      },
    );

    it('hides the view containers button for a watcher with no containers', async () => {
      mockGetWatcher.mockResolvedValue(makeWatcher({ metadata: undefined }));
      const wrapper = await mountView();
      await wrapper.get('.open').trigger('click');
      await flushPromises();

      expect(wrapper.get('.detail-content').text()).not.toContain(
        i18n.global.t('watchersView.detail.viewContainers'),
      );
    });

    it('drops a failed detail request that was superseded by closing the panel', async () => {
      const pending = Promise.withResolvers<unknown>();
      mockGetWatcher.mockReturnValueOnce(pending.promise);
      const wrapper = await mountView();
      await wrapper.get('.open').trigger('click');
      await wrapper.get('.close-detail').trigger('click');

      pending.reject(new Error('late failure'));
      await flushPromises();

      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');
      expect(wrapper.text()).not.toContain(i18n.global.t('watchersView.detail.loadError'));
    });

    it('ignores a saved event for a different watcher and refetches the open one', async () => {
      const wrapper = await mountView();
      await wrapper.get('.open').trigger('click');
      await flushPromises();
      expect(mockGetWatcher).toHaveBeenCalledTimes(1);

      const editor = wrapper.findComponent(editorStub);
      editor.vm.$emit('saved', { id: 'docker.other', name: 'local' });
      await flushPromises();
      editor.vm.$emit('saved', { id: 'docker.local', name: 'other' });
      await flushPromises();
      editor.vm.$emit('saved', { id: 'docker.local', name: 'local', agent: 'edge' });
      await flushPromises();
      expect(mockGetWatcher).toHaveBeenCalledTimes(1);

      editor.vm.$emit('saved', { id: 'docker.local', name: 'local' });
      await flushPromises();
      expect(mockGetWatcher).toHaveBeenCalledTimes(2);
    });
  });

  describe('filter bar', () => {
    it('switches the view mode and opens the filter row from the filter bar', async () => {
      const wrapper = await mountView();
      const bar = wrapper.findComponent(dataViewStubs.DataFilterBar);

      await wrapper.get('.mode-cards').trigger('click');
      expect(bar.props('modelValue')).toBe('cards');

      bar.vm.$emit('update:showFilters', true);
      await flushPromises();
      expect(bar.props('showFilters')).toBe(true);
    });

    it('counts local matches and restores both watchers from either clear control', async () => {
      mockGetAllWatchers.mockResolvedValue([
        makeWatcher(),
        makeWatcher({ id: 'docker.docker-edge', name: 'docker-edge' }),
      ]);
      const wrapper = await mountView();
      const input = wrapper.get<HTMLInputElement>('input[type="text"]');
      const bar = wrapper.getComponent(dataViewStubs.DataFilterBar);
      const visibleWatcherIds = () =>
        wrapper.findAll('.row').map((row) => row.attributes('data-row-id'));

      await input.setValue('EDGE');
      expect(visibleWatcherIds()).toEqual(['docker.docker-edge']);
      expect(bar.props()).toMatchObject({ filteredCount: 1, totalCount: 2, activeFilterCount: 1 });

      await input.setValue('zzz');
      expect(wrapper.find('.data-table').exists()).toBe(false);
      expect(bar.props()).toMatchObject({ filteredCount: 0, totalCount: 2, activeFilterCount: 1 });

      await wrapper.get('.clear-empty').trigger('click');
      expect(input.element.value).toBe('');
      expect(visibleWatcherIds()).toEqual(['docker.local', 'docker.docker-edge']);
      expect(bar.props()).toMatchObject({ filteredCount: 2, totalCount: 2, activeFilterCount: 0 });

      await input.setValue('LOC');
      expect(visibleWatcherIds()).toEqual(['docker.local']);
      const clear = bar
        .findAll('button')
        .find((button) => button.text() === i18n.global.t('watchersView.clear'));
      expect(clear).toBeDefined();
      await clear!.trigger('click');
      expect(input.element.value).toBe('');
      expect(visibleWatcherIds()).toEqual(['docker.local', 'docker.docker-edge']);
      expect(bar.props()).toMatchObject({ filteredCount: 2, totalCount: 2, activeFilterCount: 0 });
      expect(mockGetAllWatchers).toHaveBeenCalledOnce();
    });

    it('filters Containers by agent after selecting a watcher from search results', async () => {
      const edgeWatcher = makeWatcher({
        id: 'docker.docker-edge',
        name: 'docker-edge',
        agent: 'edge-02',
      });
      mockGetAllWatchers.mockResolvedValue([makeWatcher(), edgeWatcher]);
      mockGetWatcher.mockResolvedValue(edgeWatcher);
      const wrapper = await mountView();
      await wrapper.get('input[type="text"]').setValue('EDGE');
      await wrapper.get('[data-row-id="docker.docker-edge"] .open').trigger('click');
      await flushPromises();

      expect(mockGetWatcher).toHaveBeenCalledExactlyOnceWith({
        type: 'docker',
        name: 'docker-edge',
        agent: 'edge-02',
      });
      await clickViewContainers(wrapper);

      expect(mockRouterPush).toHaveBeenCalledExactlyOnceWith({
        path: ROUTES.CONTAINERS,
        query: { filterServer: 'edge-02' },
      });
    });
  });
});
