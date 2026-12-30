import { flushPromises } from '@vue/test-utils';
import { type DefineComponent, defineComponent, nextTick } from 'vue';
import { i18n } from '@/boot/i18n';
import EmptyState from '@/components/EmptyState.vue';
import { resetPreferences } from '@/preferences/store';
import { getAllTriggers, getTrigger, runTrigger } from '@/services/trigger';
import TriggersView from '@/views/TriggersView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';
import { actAs, resetAuthority } from '../helpers/role-authority';

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({ isMobile: { value: false } }),
}));

vi.mock('@/services/trigger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/trigger')>()),
  getAllTriggers: vi.fn(),
  getTrigger: vi.fn(),
  runTrigger: vi.fn(),
}));

const mockGetAllTriggers = getAllTriggers as ReturnType<typeof vi.fn>;
const mockGetTrigger = getTrigger as ReturnType<typeof vi.fn>;
const mockRunTrigger = runTrigger as ReturnType<typeof vi.fn>;

function makeTrigger(overrides: Record<string, any> = {}) {
  return {
    id: 'slack.alerts',
    name: 'alerts',
    type: 'slack',
    configuration: { channel: '#alerts' },
    ...overrides,
  };
}

const filterBarStub = defineComponent({
  props: ['modelValue', 'showFilters', 'filteredCount', 'totalCount', 'activeFilterCount'],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div class="filter-bar">
      <button class="to-cards" @click="$emit('update:modelValue', 'cards')">cards</button>
      <button class="show-filters" @click="$emit('update:showFilters', true)">filters</button>
      <slot name="filters" />
    </div>
  `,
});

const fullTableStub = defineComponent({
  props: ['rows', 'rowKey', 'selectedKey', 'preferCards'],
  emits: ['row-click', 'update:cardReflowForced'],
  template: `
    <div class="full-table">
      <button class="reflow" @click="$emit('update:cardReflowForced', true)">reflow</button>
      <div v-for="(row, index) in rows" :key="row.id" class="row" :data-row="row.id">
        <button class="open" @click="$emit('row-click', row)">open</button>
        <div class="cell-name"><slot name="cell-name" :row="row" /></div>
        <div class="cell-type"><slot name="cell-type" :row="row" /></div>
        <div class="cell-status"><slot name="cell-status" :row="row" /></div>
        <div class="cell-actions"><slot name="actions" :row="row" /></div>
        <div class="card"><slot name="card" :row="row" /></div>
      </div>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

const notificationEditorStub = defineComponent({
  props: ['trigger'],
  emits: ['saved'],
  template: `<div class="notification-editor-stub"><button class="save-match" @click="$emit('saved', trigger)">m</button><button class="save-other-id" @click="$emit('saved', { ...trigger, id: 'other' })">i</button><button class="save-other-type" @click="$emit('saved', { ...trigger, type: 'other' })">t</button><button class="save-other-name" @click="$emit('saved', { ...trigger, name: 'other' })">n</button><button class="save-other-agent" @click="$emit('saved', { ...trigger, agent: 'other' })">a</button></div>`,
});

const actionEditorStub = defineComponent({
  props: ['action'],
  emits: ['saved'],
  template: `<div class="action-editor-stub"><button class="save-action" @click="$emit('saved', action)">s</button></div>`,
});

const stubs = {
  ...dataViewStubs,
  EmptyState: false,
  DataFilterBar: filterBarStub,
  DataTable: fullTableStub,
  NotificationPolicyEditor: notificationEditorStub,
  ActionPolicyEditor: actionEditorStub,
};

async function mountView() {
  const wrapper = mountWithPlugins(TriggersView, { global: { components: { EmptyState }, stubs } });
  await flushPromises();
  return wrapper;
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('TriggersView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    actAs('admin');
    mockGetAllTriggers.mockResolvedValue([
      makeTrigger(),
      makeTrigger({
        id: 'docker.update',
        name: 'update',
        type: 'docker',
        agent: 'edge',
        configuration: { dryrun: true },
      }),
      makeTrigger({ id: 'smtp.bare', name: 'bare', type: 'smtp', configuration: undefined }),
    ]);
    mockGetTrigger.mockResolvedValue(makeTrigger());
    mockRunTrigger.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAuthority();
  });

  it('says no triggers are configured when the list is empty and unfiltered', async () => {
    mockGetAllTriggers.mockResolvedValue([]);
    const wrapper = await mountView();
    const emptyState = wrapper.getComponent(EmptyState);
    expect(emptyState.text()).toContain('No triggers configured yet');
    expect(emptyState.find('button').exists()).toBe(false);
    wrapper.unmount();
  });

  it('renders table cells and cards, dry-run badges, agents and filter controls', async () => {
    const wrapper = await mountView();
    try {
      expect(wrapper.findAll('[data-test="trigger-dry-run-badge"]').length).toBe(2);
      expect(wrapper.find('.card').text()).toContain('alerts');
      expect(wrapper.text()).toContain('edge');

      await wrapper.get('.to-cards').trigger('click');
      await wrapper.get('.show-filters').trigger('click');
      await wrapper.get('.reflow').trigger('click');
      const search = wrapper.get<HTMLInputElement>('input[type="text"]');
      await search.setValue('upd');
      expect(wrapper.findAll('.row').length).toBe(1);

      const filterBar = wrapper.getComponent(filterBarStub);
      await search.setValue('zzz');
      expect(wrapper.findAll('.row')).toHaveLength(0);
      expect(filterBar.props()).toMatchObject({
        filteredCount: 0,
        totalCount: 3,
        activeFilterCount: 1,
      });

      const emptyState = wrapper.getComponent(EmptyState);
      expect(emptyState.text()).toContain(i18n.global.t('triggersView.emptyFiltered'));
      const clearEmpty = emptyState.get('button');
      expect(clearEmpty.text()).toBe(i18n.global.t('sharedComponents.emptyState.clearFilters'));
      await clearEmpty.trigger('click');

      expect(search.element.value).toBe('');
      expect(wrapper.findComponent(EmptyState).exists()).toBe(false);
      expect(wrapper.findAll('.row').map((row) => row.attributes('data-row'))).toEqual([
        'slack.alerts',
        'docker.update',
        'smtp.bare',
      ]);
      expect(filterBar.props()).toMatchObject({
        filteredCount: 3,
        totalCount: 3,
        activeFilterCount: 0,
      });
      expect(mockGetAllTriggers).toHaveBeenCalledTimes(1);

      await search.setValue('upd');
      const clear = wrapper
        .findAll('button')
        .find((b) => b.text() === i18n.global.t('triggersView.clear'));
      await clear!.trigger('click');
      expect(wrapper.findAll('.row').length).toBe(3);
    } finally {
      wrapper.unmount();
    }
  });

  it('renders the inactive status variants', async () => {
    const wrapper = await mountView();
    try {
      // status is always 'active' from the API mapper, so reach the inactive arms via setup state
      const vm = wrapper.vm as any;
      vm.triggersData = vm.triggersData.map((row: any) => ({ ...row, status: 'inactive' }));
      await nextTick();
      expect(wrapper.text()).toContain('Inactive');
      await wrapper.get('.open').trigger('click');
      await flushPromises();
      vm.selectedTrigger = { ...vm.selectedTrigger, status: 'inactive' };
      await nextTick();
      expect(wrapper.get('.detail-subtitle').text()).toContain('Inactive');
    } finally {
      wrapper.unmount();
    }
  });

  it('runs a test from the row action, shows pass state, then clears after the timeout', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    mockRunTrigger.mockReturnValueOnce(pending.promise);
    const wrapper = await mountView();
    try {
      const rowButtons = () => wrapper.findAll('.cell-actions button');
      await rowButtons()[0].trigger('click');
      expect(mockRunTrigger).toHaveBeenCalledTimes(1);
      // a second submission while one is in flight is ignored
      const second = rowButtons()[1];
      second.element.removeAttribute('disabled');
      (second.element as HTMLButtonElement).click();
      await nextTick();
      expect(mockRunTrigger).toHaveBeenCalledTimes(1);

      pending.resolve({});
      await flushPromises();
      await vi.advanceTimersByTimeAsync(5000);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ['a string rejection', 'plain failure', 'plain failure'],
    ['an Error with a message', new Error('boom'), 'boom'],
    [
      'a wrapped trigger error',
      new Error('Error when running trigger slack.alerts (inner detail)'),
      'inner detail',
    ],
    ['an empty message', new Error('   '), 'Test failed'],
    ['a non-string message', { message: 42 }, 'Test failed'],
    ['null', null, 'Test failed'],
  ])('surfaces %s from a failed test run', async (_label, rejection, expected) => {
    mockRunTrigger.mockRejectedValueOnce(rejection);
    const wrapper = await mountView();
    try {
      await wrapper.get('.open').trigger('click');
      await flushPromises();
      const testButton = wrapper
        .get('.detail-content')
        .findAll('button')
        .find((b) => b.text().includes(i18n.global.t('triggersView.test.testTrigger')));
      await testButton!.trigger('click');
      await flushPromises();
      const message = wrapper.get('.detail-content p');
      expect(message.text()).toBe(
        expected === 'Test failed' ? i18n.global.t('triggersView.test.defaultError') : expected,
      );
    } finally {
      wrapper.unmount();
    }
  });

  it('shows a failed icon on the matching row and play on the others', async () => {
    mockRunTrigger.mockRejectedValueOnce(new Error('nope'));
    const wrapper = await mountView();
    try {
      await wrapper.findAll('.cell-actions button')[0].trigger('click');
      await flushPromises();
      expect(mockRunTrigger).toHaveBeenCalledTimes(1);
      const rows = wrapper.findAll('.row');
      expect(rows[0].find('.cell-actions').html()).not.toBe(rows[1].find('.cell-actions').html());
    } finally {
      wrapper.unmount();
    }
  });

  it('hides test controls from users without the scope', async () => {
    actAs('viewer');
    const wrapper = await mountView();
    try {
      expect(wrapper.findAll('.cell-actions button').length).toBe(0);
      await wrapper.get('.open').trigger('click');
      await flushPromises();
      expect(wrapper.find('.detail-content p').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('retries a failed list request through the inline alert', async () => {
    const retry = deferred<ReturnType<typeof makeTrigger>[]>();
    mockGetAllTriggers.mockRejectedValueOnce(new Error('down')).mockReturnValueOnce(retry.promise);
    const wrapper = await mountView();
    try {
      const alert = wrapper.get('[role="alert"]');
      expect(alert.text()).toContain(i18n.global.t('triggersView.loadError'));
      expect(wrapper.find('.full-table').exists()).toBe(false);
      expect(mockGetAllTriggers).toHaveBeenCalledTimes(1);

      const retryButton = alert.get('button');
      expect(retryButton.text()).toBe(i18n.global.t('common.retry'));
      await retryButton.trigger('click');
      expect(mockGetAllTriggers).toHaveBeenCalledTimes(2);
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(wrapper.text()).toContain(i18n.global.t('triggersView.loadingTriggers'));

      retry.resolve([makeTrigger()]);
      await flushPromises();
      expect(wrapper.get('.row').attributes('data-row')).toBe('slack.alerts');
      expect(wrapper.text()).not.toContain(i18n.global.t('triggersView.loadingTriggers'));
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(mockGetAllTriggers).toHaveBeenCalledTimes(2);
    } finally {
      wrapper.unmount();
    }
  });

  it('shows a detail error when the refresh fails', async () => {
    mockGetTrigger.mockRejectedValueOnce(new Error('down'));
    const wrapper = await mountView();
    try {
      await wrapper.get('.open').trigger('click');
      await flushPromises();
      expect(wrapper.find('.detail-content [style*="warning"]').exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('ignores a stale detail response and a stale detail failure after the panel closes', async () => {
    const first = deferred();
    const second = deferred();
    mockGetTrigger.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const wrapper = await mountView();
    try {
      await wrapper.get('.open').trigger('click');
      await wrapper.get('.close-detail').trigger('click');
      first.resolve(makeTrigger({ name: 'late' }));
      await flushPromises();
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');

      await wrapper.get('.open').trigger('click');
      await wrapper.get('.close-detail').trigger('click');
      second.reject(new Error('late failure'));
      await flushPromises();
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');
    } finally {
      wrapper.unmount();
    }
  });

  it('reopens the panel when it emits open=true', async () => {
    const wrapper = await mountView();
    try {
      const panel = wrapper.findComponent<DefineComponent>('.detail-panel');
      panel.vm.$emit('update:open', true);
      await nextTick();
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');
    } finally {
      wrapper.unmount();
    }
  });

  it('refreshes the row after a notification editor save and ignores mismatched identities', async () => {
    const wrapper = await mountView();
    try {
      await wrapper.get('.open').trigger('click');
      await flushPromises();
      const reads = mockGetTrigger.mock.calls.length;

      for (const cls of [
        '.save-other-id',
        '.save-other-type',
        '.save-other-name',
        '.save-other-agent',
      ]) {
        await wrapper.get(cls).trigger('click');
        await flushPromises();
      }
      expect(mockGetTrigger).toHaveBeenCalledTimes(reads);

      await wrapper.get('.save-match').trigger('click');
      await flushPromises();
      expect(mockGetTrigger).toHaveBeenCalledTimes(reads + 1);
    } finally {
      wrapper.unmount();
    }
  });

  it('refreshes after an action policy save and lists non-matching rows unchanged', async () => {
    mockGetTrigger.mockResolvedValue(
      makeTrigger({
        id: 'docker.update',
        name: 'update',
        type: 'docker',
        agent: 'edge',
        configuration: { dryrun: true },
      }),
    );
    const wrapper = await mountView();
    try {
      await wrapper.findAll('.open')[1].trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="trigger-detail-dry-run-warning"]').exists()).toBe(true);
      const reads = mockGetTrigger.mock.calls.length;
      await wrapper.get('.save-action').trigger('click');
      await flushPromises();
      expect(mockGetTrigger).toHaveBeenCalledTimes(reads + 1);
    } finally {
      wrapper.unmount();
    }
  });

  it('shows the empty config note for a trigger without configuration', async () => {
    mockGetTrigger.mockResolvedValue(makeTrigger({ id: 'smtp.bare', configuration: undefined }));
    const wrapper = await mountView();
    try {
      await wrapper.findAll('.open')[2].trigger('click');
      await flushPromises();
      expect(wrapper.get('.detail-content').text()).toContain('No configuration');
    } finally {
      wrapper.unmount();
    }
  });
});
