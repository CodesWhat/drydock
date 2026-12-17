import { flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { i18n } from '@/boot/i18n';
import { resetPreferences } from '@/preferences/store';
import { getAllAuthentications, getAuthentication } from '@/services/authentication';
import AuthView from '@/views/AuthView.vue';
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

vi.mock('@/services/authentication', () => ({
  getAllAuthentications: vi.fn(),
  getAuthentication: vi.fn(),
}));

const mockGetAll = getAllAuthentications as ReturnType<typeof vi.fn>;
const mockGetOne = getAuthentication as ReturnType<typeof vi.fn>;

function makeAuth(overrides: Record<string, any> = {}) {
  return {
    id: 'auth-basic',
    name: 'Local Basic',
    type: 'basic',
    configuration: { users: 'local' },
    ...overrides,
  };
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

// Renders every slot for the real rows plus injected rows, and emits arbitrary row-click payloads.
const injectedRows = vi.hoisted(() => ({ value: [] as Record<string, any>[] }));
const slotTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey'],
  emits: ['row-click'],
  setup() {
    return { injectedRows };
  },
  template: `
    <div class="data-table">
      <div v-for="row in [...(rows || []), ...injectedRows.value]" :key="row.id" class="slot-row">
        <button class="open-row" :data-id="row.id" @click="$emit('row-click', row)">Open</button>
        <div class="cell-name"><slot name="cell-name" :row="row" /></div>
        <div class="cell-type"><slot name="cell-type" :row="row" /></div>
        <div class="cell-status"><slot name="cell-status" :row="row" /></div>
        <div class="card"><slot name="card" :row="row" /></div>
      </div>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

async function mountView(stubs: Record<string, unknown> = {}) {
  const wrapper = mountWithPlugins(AuthView, {
    global: { stubs: { ...dataViewStubs, ...stubs } },
  });
  await flushPromises();
  return wrapper;
}

describe('AuthView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockRoute.query = {};
    injectedRows.value = [];
    mockGetAll.mockResolvedValue([makeAuth()]);
    mockGetOne.mockResolvedValue(makeAuth());
  });

  it('falls back to the raw type label for unknown provider types in cells, cards and header', async () => {
    mockGetAll.mockResolvedValue([makeAuth({ id: 'a-custom', name: 'Custom', type: 'ldap' })]);
    const wrapper = await mountView({ DataTable: slotTableStub });

    expect(wrapper.get('.cell-type').text()).toBe('ldap');
    expect(wrapper.get('.card').text()).toContain('ldap');
    expect(wrapper.get('.cell-name').text()).toBe('Custom');

    mockGetOne.mockResolvedValue(makeAuth({ id: 'a-custom', name: 'Custom', type: 'ldap' }));
    await wrapper.get('.open-row').trigger('click');
    await flushPromises();
    expect(wrapper.get('.detail-header').text()).toContain('ldap');
  });

  it('renders oidc badges and inactive status in cells, cards and the detail panel', async () => {
    injectedRows.value = [
      {
        id: 'a-oidc',
        name: 'OIDC One',
        type: 'oidc',
        status: 'disabled',
        config: {},
        agent: 'edge',
      },
    ];
    const wrapper = await mountView({ DataTable: slotTableStub });

    const cellTypes = wrapper.findAll('.cell-type').map((cell) => cell.text());
    expect(cellTypes).toEqual(['Basic', 'OIDC']);
    expect(wrapper.findAll('.cell-status').map((cell) => cell.text())).toEqual([
      'Active',
      'Inactive',
    ]);
    const cards = wrapper.findAll('.card');
    expect(cards[1].text()).toContain('Inactive');
    expect(cards[1].text()).toContain('OIDC');

    mockGetOne.mockResolvedValue(makeAuth({ id: 'a-oidc', name: 'OIDC One', type: 'oidc' }));
    await wrapper.findAll('.open-row')[1].trigger('click');
    await flushPromises();
    expect(mockGetOne).toHaveBeenCalledWith({ type: 'oidc', name: 'OIDC One', agent: 'edge' });
    expect(wrapper.get('.detail-subtitle').text()).toBe('Inactive');
    expect(wrapper.get('.detail-content').text()).toContain('users');
  });

  it('shows the detail error and clears the loading indicator when the detail request fails', async () => {
    const pending = deferred<unknown>();
    mockGetOne.mockReturnValue(pending.promise);
    const wrapper = await mountView();

    await wrapper.get('.row-click-first').trigger('click');
    expect(wrapper.get('.detail-content').text()).toContain(
      i18n.global.t('authView.detailRefreshing'),
    );

    pending.reject(new Error('nope'));
    await flushPromises();

    const content = wrapper.get('.detail-content').text();
    expect(content).toContain(i18n.global.t('authView.detailLoadError'));
    expect(content).not.toContain(i18n.global.t('authView.detailRefreshing'));
  });

  it('ignores a stale detail result and a stale detail failure', async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    mockGetAll.mockResolvedValue([
      makeAuth({ id: 'one', name: 'one' }),
      makeAuth({ id: 'two', name: 'two' }),
    ]);
    mockGetOne.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const wrapper = await mountView();

    await wrapper.get('.row-click-first').trigger('click');
    await wrapper.get('.row-click-second').trigger('click');

    first.reject(new Error('stale failure'));
    await flushPromises();
    expect(wrapper.get('.detail-content').text()).not.toContain(
      i18n.global.t('authView.detailLoadError'),
    );
    expect(wrapper.get('.detail-content').text()).toContain(
      i18n.global.t('authView.detailRefreshing'),
    );

    second.resolve(makeAuth({ id: 'two', name: 'two', configuration: { fresh: 'yes' } }));
    await flushPromises();
    expect(wrapper.get('.detail-content').text()).toContain('fresh');
    expect(wrapper.get('.detail-content').text()).not.toContain(
      i18n.global.t('authView.detailRefreshing'),
    );
  });

  it('drops a detail result that arrives after the panel was closed', async () => {
    const pending = deferred<unknown>();
    mockGetOne.mockReturnValue(pending.promise);
    const wrapper = await mountView();

    await wrapper.get('.row-click-first').trigger('click');
    await wrapper.get('.close-detail').trigger('click');
    expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');

    pending.resolve(makeAuth({ configuration: { late: 'value' } }));
    await flushPromises();
    expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');
    expect(wrapper.get('.detail-content').text()).not.toContain('late');
  });

  it('keeps the detail panel open when the panel reports it opened', async () => {
    const wrapper = await mountView();
    expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');

    wrapper.findComponent(dataViewStubs.DetailPanel).vm.$emit('update:open', true);
    await flushPromises();
    expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');
  });

  it('wires the filter bar view-mode and filter-visibility models', async () => {
    const wrapper = await mountView();
    const bar = wrapper.findComponent(dataViewStubs.DataFilterBar);

    expect(bar.props('showFilters')).toBe(false);
    bar.vm.$emit('update:showFilters', true);
    await flushPromises();
    expect(bar.props('showFilters')).toBe(true);

    await wrapper.get('.mode-cards').trigger('click');
    expect(bar.props('modelValue')).toBe('cards');
  });

  it('filters by name, offers clear actions, and restores rows', async () => {
    mockGetAll.mockResolvedValue([
      makeAuth({ id: 'one', name: 'Alpha' }),
      makeAuth({ id: 'two', name: 'Beta' }),
    ]);
    const wrapper = await mountView();

    const input = wrapper.get('input[type="text"]');
    await input.setValue('ALPHA');
    expect(wrapper.get('.data-table').attributes('data-row-count')).toBe('1');

    await input.setValue('nomatch');
    expect(wrapper.get('.data-table').attributes('data-row-count')).toBe('0');
    await wrapper.get('.clear-empty').trigger('click');
    expect(wrapper.get('.data-table').attributes('data-row-count')).toBe('2');

    await input.setValue('beta');
    const clearLabel = i18n.global.t('authView.clearFilter');
    const clearButton = wrapper.findAll('button').find((b) => b.text() === clearLabel);
    expect(clearButton).toBeDefined();
    await clearButton?.trigger('click');
    expect((input.element as HTMLInputElement).value).toBe('');
    expect(wrapper.get('.data-table').attributes('data-row-count')).toBe('2');
  });
});
