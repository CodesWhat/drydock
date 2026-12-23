import { flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { resetPreferences } from '@/preferences/store';
import { getAllRegistries, getRegistry } from '@/services/registry';
import RegistriesView from '@/views/RegistriesView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

const { mockRoute } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown> },
}));

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: { value: false },
  }),
}));

vi.mock('@/services/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/registry')>()),
  getAllRegistries: vi.fn(),
  getRegistry: vi.fn(),
}));

const mockGetAllRegistries = getAllRegistries as ReturnType<typeof vi.fn>;
const mockGetRegistry = getRegistry as ReturnType<typeof vi.fn>;

type Row = Record<string, any>;

/** Rows the stub table renders instead of the ones the view hands it (null = use the view's). */
let overrideRows: Row[] | null = null;

function makeRegistry(overrides: Record<string, any> = {}) {
  return {
    id: 'registry-1',
    name: 'Docker Hub',
    type: 'hub',
    configuration: { url: 'https://registry-1.docker.io' },
    ...overrides,
  };
}

function makeRow(overrides: Row = {}): Row {
  return {
    id: 'registry-1',
    name: 'Docker Hub',
    type: 'hub',
    status: 'connected',
    config: {},
    agent: undefined,
    ...overrides,
  };
}

const slotTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey'],
  emits: ['row-click', 'update:cardReflowForced'],
  computed: {
    shown(): Row[] {
      return overrideRows ?? this.rows ?? [];
    },
  },
  template: `
    <div class="data-table" :data-row-count="shown.length">
      <article v-for="row in shown" :key="row.id" class="row" :data-row-id="row.id">
        <button class="open" @click="$emit('row-click', row)">open</button>
        <div class="cell-name"><slot name="cell-name" :row="row" /></div>
        <div class="cell-type"><slot name="cell-type" :row="row" /></div>
        <div class="cell-status"><slot name="cell-status" :row="row" /></div>
        <div class="cell-url"><slot name="cell-url" :row="row" /></div>
        <div class="card"><slot name="card" :row="row" /></div>
      </article>
      <slot name="empty" v-if="shown.length === 0" />
    </div>
  `,
});

const filterBarStub = defineComponent({
  props: ['modelValue', 'showFilters', 'filteredCount', 'totalCount', 'activeFilterCount'],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div class="filter-bar" :data-mode="modelValue" :data-show="String(showFilters)">
      <button class="to-cards" @click="$emit('update:modelValue', 'cards')">cards</button>
      <button class="to-filters" @click="$emit('update:showFilters', true)">filters</button>
      <slot name="filters" />
    </div>
  `,
});

async function mountView() {
  const wrapper = mountWithPlugins(RegistriesView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: filterBarStub,
        DataTable: slotTableStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('RegistriesView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockRoute.query = {};
    overrideRows = null;
    mockGetAllRegistries.mockResolvedValue([makeRegistry()]);
    mockGetRegistry.mockResolvedValue(makeRegistry());
  });

  it('renders a themed badge label for each well-known registry type', async () => {
    mockGetAllRegistries.mockResolvedValue([
      makeRegistry({ id: 'r-hub', name: 'a', type: 'hub' }),
      makeRegistry({ id: 'r-ghcr', name: 'b', type: 'ghcr' }),
      makeRegistry({ id: 'r-quay', name: 'c', type: 'quay' }),
      makeRegistry({ id: 'r-ecr', name: 'd', type: 'ecr' }),
      makeRegistry({ id: 'r-gitlab', name: 'e', type: 'gitlab' }),
      makeRegistry({ id: 'r-other', name: 'f', type: 'custom' }),
    ]);

    const wrapper = await mountView();

    const labels = wrapper.findAll('.cell-name').map((cell) => cell.text());
    expect(labels).toEqual(['Hub', 'GHCR', 'Quay', 'ECR', 'GitLab', 'CUSTOM']);
  });

  it('classifies a registry as private for each credential field and public otherwise', async () => {
    mockGetAllRegistries.mockResolvedValue([
      makeRegistry({ id: 'r-token', name: 'token', configuration: { token: 'x' } }),
      makeRegistry({ id: 'r-password', name: 'password', configuration: { password: 'x' } }),
      makeRegistry({ id: 'r-login', name: 'login', configuration: { login: 'x' } }),
      makeRegistry({ id: 'r-username', name: 'username', configuration: { username: 'x' } }),
      makeRegistry({ id: 'r-empty', name: 'empty', configuration: { token: '', password: '' } }),
      makeRegistry({ id: 'r-text', name: 'text', configuration: 'plain-string' }),
      makeRegistry({ id: 'r-null', name: 'null', configuration: null }),
    ]);

    const wrapper = await mountView();

    const kinds = wrapper
      .findAll('.row')
      .map((row) => (row.find('.cell-type').text().includes('Private') ? 'private' : 'public'));
    expect(kinds).toEqual([
      'private',
      'private',
      'private',
      'private',
      'public',
      'public',
      'public',
    ]);
  });

  it('resolves the URL from config, then the provider default, then an empty string', async () => {
    mockGetAllRegistries.mockResolvedValue([
      makeRegistry({ id: 'r-cfg', type: 'hub', configuration: { url: 'https://mine.example' } }),
      makeRegistry({ id: 'r-default', type: 'ghcr', configuration: {} }),
      makeRegistry({ id: 'r-none', type: 'custom', configuration: {} }),
      makeRegistry({ id: 'r-str', type: 'quay', configuration: 'plain-string' }),
    ]);

    const wrapper = await mountView();

    const urls = wrapper.findAll('.cell-url').map((cell) => cell.text());
    expect(urls).toEqual(['https://mine.example', 'https://ghcr.io', '', 'https://quay.io']);
  });

  it('renders connected, error and unknown statuses in the table, card and detail views', async () => {
    overrideRows = [
      makeRow({ id: 'r-ok', status: 'connected' }),
      makeRow({ id: 'r-err', status: 'error' }),
      makeRow({ id: 'r-unk', status: 'pending' }),
    ];

    const wrapper = await mountView();

    const labels = wrapper.findAll('.cell-status').map((cell) => cell.text());
    expect(labels).toEqual(['Connected', 'Error', 'Unknown']);
    const icons = wrapper
      .findAll('.cell-status .app-icon-stub')
      .map((icon) => icon.attributes('data-icon'));
    expect(icons).toEqual(['check', 'xmark', 'warning']);
    expect(wrapper.findAll('.card')[1].text()).toContain('Error');

    await wrapper.find('[data-row-id="r-err"] .open').trigger('click');
    await flushPromises();
    expect(wrapper.find('.detail-content').text()).toContain('Error');
  });

  it('keeps an error status in the detail view when the refresh fails', async () => {
    overrideRows = [makeRow({ id: 'r-err', status: 'error' })];
    mockGetAllRegistries.mockResolvedValue([]);
    mockGetRegistry.mockRejectedValue(new Error('nope'));

    const wrapper = await mountView();
    await wrapper.find('.open').trigger('click');
    await flushPromises();

    const detail = wrapper.find('.detail-content');
    expect(detail.text()).toContain('Error');
    expect(detail.text()).toContain('Unable to load latest registry details');
  });

  it('updates the view mode and filter visibility from the filter bar', async () => {
    const wrapper = await mountView();

    await wrapper.find('.to-cards').trigger('click');
    await wrapper.find('.to-filters').trigger('click');

    expect(wrapper.find('.filter-bar').attributes('data-mode')).toBe('cards');
    expect(wrapper.find('.filter-bar').attributes('data-show')).toBe('true');
  });

  it('shows the lock icon for a private registry in the detail panel', async () => {
    mockGetAllRegistries.mockResolvedValue([
      makeRegistry({ configuration: { url: 'https://p.example', token: 'secret' } }),
    ]);
    mockGetRegistry.mockResolvedValue(
      makeRegistry({ configuration: { url: 'https://p.example', token: 'secret' } }),
    );

    const wrapper = await mountView();
    await wrapper.find('.open').trigger('click');
    await flushPromises();

    const icons = wrapper
      .find('.detail-content')
      .findAll('.app-icon-stub')
      .map((icon) => icon.attributes('data-icon'));
    expect(icons).toContain('lock');
    expect(wrapper.find('.detail-content').text()).toContain('Private');
  });

  it('shows the placeholder subtitle URL and closes the detail panel from the panel event', async () => {
    const wrapper = await mountView();
    expect(wrapper.find('.detail-subtitle').text()).toBe('');

    await wrapper.find('.open').trigger('click');
    await flushPromises();
    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');
    expect(wrapper.find('.detail-subtitle').text()).toContain('https://registry-1.docker.io');

    await wrapper.find('.close-detail').trigger('click');
    await flushPromises();
    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');
    expect(wrapper.find('.detail-content').text()).toBe('');
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
  });

  it('opens the panel when the panel asks to open', async () => {
    const wrapper = await mountView();
    const panel = wrapper.findComponent(dataViewStubs.DetailPanel);

    panel.vm.$emit('update:open', true);
    await flushPromises();

    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');
  });

  it('ignores a stale detail response when another row was opened meanwhile', async () => {
    mockGetAllRegistries.mockResolvedValue([
      makeRegistry({ id: 'r-1', name: 'first' }),
      makeRegistry({ id: 'r-2', name: 'second' }),
    ]);
    const first = deferred<ReturnType<typeof makeRegistry>>();
    const second = deferred<ReturnType<typeof makeRegistry>>();
    mockGetRegistry.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const wrapper = await mountView();
    const opens = wrapper.findAll('.open');
    await opens[0].trigger('click');
    await opens[1].trigger('click');

    second.resolve(
      makeRegistry({ id: 'r-2', name: 'second', configuration: { namespace: 'second-ns' } }),
    );
    await flushPromises();
    first.resolve(
      makeRegistry({ id: 'r-1', name: 'first', configuration: { namespace: 'first-ns' } }),
    );
    await flushPromises();

    const detail = wrapper.find('.detail-content').text();
    expect(detail).toContain('second-ns');
    expect(detail).not.toContain('first-ns');
    expect(detail).not.toContain('Refreshing');
  });

  it('ignores a stale detail failure when another row was opened meanwhile', async () => {
    mockGetAllRegistries.mockResolvedValue([
      makeRegistry({ id: 'r-1', name: 'first' }),
      makeRegistry({ id: 'r-2', name: 'second' }),
    ]);
    const first = deferred<ReturnType<typeof makeRegistry>>();
    const second = deferred<ReturnType<typeof makeRegistry>>();
    mockGetRegistry.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const wrapper = await mountView();
    const opens = wrapper.findAll('.open');
    await opens[0].trigger('click');
    await opens[1].trigger('click');

    first.reject(new Error('late'));
    await flushPromises();
    expect(wrapper.find('.detail-content').text()).not.toContain('Unable to load latest');
    expect(wrapper.find('.detail-content').text()).toContain('Refreshing');

    second.resolve(makeRegistry({ id: 'r-2', name: 'second' }));
    await flushPromises();
    expect(wrapper.find('.detail-content').text()).not.toContain('Refreshing');
  });

  it('drops a detail response that arrives after the panel was closed', async () => {
    const pending = deferred<ReturnType<typeof makeRegistry>>();
    mockGetRegistry.mockReturnValueOnce(pending.promise);

    const wrapper = await mountView();
    await wrapper.find('.open').trigger('click');
    await wrapper.find('.close-detail').trigger('click');

    pending.resolve(makeRegistry({ configuration: { namespace: 'late-ns' } }));
    await flushPromises();

    expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');
    expect(wrapper.text()).not.toContain('late-ns');
  });

  it('restores local counts and rows after clearing a dotted link or an empty search result', async () => {
    mockRoute.query = { q: 'gcr.public' };
    mockGetAllRegistries.mockResolvedValue([
      makeRegistry({ id: 'a', type: 'hub', name: 'public' }),
      makeRegistry({ id: 'b', type: 'gcr', name: 'public' }),
      makeRegistry({ id: 'c', type: 'gcr', name: 'internal' }),
    ]);

    const wrapper = await mountView();
    const search = wrapper.get<HTMLInputElement>('input[type="text"]');
    const filterBar = wrapper.getComponent(filterBarStub);
    const expectResults = (query: string, ids: string[]) => {
      expect(search.element.value).toBe(query);
      expect(filterBar.props()).toMatchObject({
        filteredCount: ids.length,
        totalCount: 3,
        activeFilterCount: query ? 1 : 0,
      });
      expect(wrapper.findAll('.row').map((row) => row.attributes('data-row-id'))).toEqual(ids);
    };

    expectResults('gcr.public', ['b']);
    const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear');
    expect(clear).toBeDefined();
    await clear?.trigger('click');
    expectResults('', ['a', 'b', 'c']);

    await search.setValue('PUBLIC');
    expectResults('PUBLIC', ['a', 'b']);
    await search.setValue('hub');
    expectResults('hub', ['a']);
    await search.setValue('zzz-no-match');
    expectResults('zzz-no-match', []);
    await wrapper.get('.clear-empty').trigger('click');
    await flushPromises();
    expectResults('', ['a', 'b', 'c']);
    expect(mockGetAllRegistries).toHaveBeenCalledTimes(1);
  });
});
