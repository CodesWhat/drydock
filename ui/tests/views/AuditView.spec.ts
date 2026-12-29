import { flushPromises } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import { i18n, setI18nLocale } from '@/boot/i18n';
import { VIEW_TABLE_COLUMN_KEYS } from '@/preferences/schema';
import { preferences, resetPreferences } from '@/preferences/store';
import { exportAuditLog, getAuditLog } from '@/services/audit';
import { downloadTextFile } from '@/utils/download-text';
import AuditView from '@/views/AuditView.vue';
import { BACKEND_AUDIT_ACTIONS } from '../helpers/audit-actions';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

const { mockRoute } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown> },
}));

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
}));

vi.mock('@/services/audit', () => ({
  getAuditLog: vi.fn(),
  exportAuditLog: vi.fn(),
}));

vi.mock('@/utils/download-text', () => ({
  downloadTextFile: vi.fn(() => true),
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: { value: false },
  }),
}));

const auditFilterBarStub = defineComponent({
  props: ['showFilters', 'filteredCount', 'totalCount', 'countLabel', 'activeFilterCount'],
  emits: ['update:showFilters'],
  template: `
    <div class="data-filter-bar">
      <slot name="filters" />
      <slot name="extra-buttons" />
    </div>
  `,
});

const stubs: Record<string, any> = {
  DataViewLayout: defineComponent({
    template: '<div class="data-view-layout"><slot /><slot name="panel" /></div>',
  }),
  DataFilterBar: auditFilterBarStub,
  DataTable: defineComponent({
    props: ['columns', 'rows', 'rowKey', 'selectedKey', 'hiddenColumnKeys'],
    emits: ['row-click'],
    template: `
      <div class="data-table" :data-row-count="rows.length" :data-selected-key="selectedKey || ''">
        <div
          v-for="col in (columns || []).filter((c) => !(hiddenColumnKeys || []).includes(c.key))"
          :key="col.key"
          class="dt-header"
          :data-col-key="col.key">
          {{ col.label }}
        </div>
        <div v-for="(row, index) in rows" :key="row.id" class="data-table-row">
          <button
            v-if="row"
            :class="index === 0 ? 'row-click-first' : index === 1 ? 'row-click-second' : 'row-click-other'"
            @click="$emit('row-click', row)"
          >
            Open {{ index + 1 }}
          </button>
          <slot name="cell-timestamp" :row="row" />
          <slot name="cell-action" :row="row" />
          <slot name="cell-actor" :row="row" />
          <slot name="cell-containerName" :row="row" />
          <slot name="cell-status" :row="row" />
          <slot name="cell-details" :row="row" />
        </div>
      </div>
    `,
  }),
  DataTableColumnPicker: dataViewStubs.DataTableColumnPicker,
  DetailPanel: defineComponent({
    props: ['open', 'isMobile', 'showSizeControls', 'showFullPage'],
    emits: ['update:open'],
    template: `
      <div class="detail-panel" :data-open="String(open)">
        <button class="close-detail" @click="$emit('update:open', false)">Close</button>
        <div class="detail-header"><slot name="header" /></div>
        <div class="detail-subtitle"><slot name="subtitle" /></div>
        <div class="detail-content"><slot /></div>
      </div>
    `,
  }),
  EmptyState: defineComponent({
    props: ['icon', 'message', 'showClear'],
    emits: ['clear'],
    template: `
      <div class="empty-state">
        <span>{{ message }}</span>
        <button v-if="showClear" class="clear-empty" @click="$emit('clear')">Clear</button>
      </div>
    `,
  }),
};

const auditCardFilterBarStub = defineComponent({
  props: [
    'modelValue',
    'viewModes',
    'showFilters',
    'filteredCount',
    'totalCount',
    'activeFilterCount',
    'hideViewToggle',
  ],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div
      class="data-filter-bar audit-card-filter"
      :data-mode="modelValue"
      :data-hide-view-toggle="String(hideViewToggle)">
      <button
        v-for="mode in (viewModes || [{ id: 'table' }, { id: 'cards' }])"
        :key="mode.id"
        :class="'mode-' + mode.id"
        :data-active="String(modelValue === mode.id)"
        @click="$emit('update:modelValue', mode.id)">
        {{ mode.id }}
      </button>
      <slot name="filters" />
      <slot name="extra-buttons" />
    </div>
  `,
});

const auditCardDataTableStub = defineComponent({
  props: [
    'columns',
    'rows',
    'rowKey',
    'selectedKey',
    'sortKey',
    'sortAsc',
    'preferCards',
    'hiddenColumnKeys',
  ],
  emits: ['row-click', 'update:cardReflowForced'],
  template: `
    <div
      class="data-table audit-card-table"
      :data-row-count="rows?.length ?? 0"
      :data-prefer-cards="String(preferCards)"
      :data-selected-key="selectedKey || ''">
      <button class="force-card-reflow" @click="$emit('update:cardReflowForced', true)">
        Force cards
      </button>
      <button class="clear-card-reflow" @click="$emit('update:cardReflowForced', false)">
        Clear cards
      </button>
      <article
        v-for="row in rows || []"
        :key="row[rowKey || 'id']"
        class="audit-card"
        :data-card-id="row[rowKey || 'id']">
        <slot name="card" :row="row" />
      </article>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

async function mountAuditCardView() {
  const wrapper = mountWithPlugins(AuditView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: auditCardFilterBarStub,
        DataTable: auditCardDataTableStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

const mockGetAuditLog = getAuditLog as ReturnType<typeof vi.fn>;

function makeEntry(overrides: Record<string, any> = {}) {
  return {
    id: 'e1',
    timestamp: '2026-01-10T11:22:33.000Z',
    action: 'update-applied',
    containerName: 'nginx',
    containerImage: 'nginx:1.0',
    fromVersion: '1.0.0',
    toVersion: '1.1.0',
    triggerName: 'nightly',
    status: 'success',
    details: 'upgrade complete',
    ...overrides,
  };
}

async function mountAuditView() {
  const wrapper = mountWithPlugins(AuditView, {
    global: { stubs },
  });
  await flushPromises();
  return wrapper;
}

function findButtonByIcon(wrapper: any, icon: string) {
  return wrapper
    .findAll('button')
    .find((button: any) => button.find(`.app-icon-stub[data-icon="${icon}"]`).exists());
}

describe('AuditView', () => {
  it('says there are no audit entries yet when the log is empty and unfiltered', async () => {
    vi.mocked(getAuditLog).mockResolvedValue({ entries: [], total: 0, page: 1, limit: 50 });
    const wrapper = await mountAuditView();
    expect(wrapper.find('.empty-state').text()).toContain('No audit entries yet');

    await wrapper.find('input[name="container-name"]').setValue('redis');
    await flushPromises();
    expect(wrapper.find('.empty-state').text()).toContain('No audit entries match your filters');
    wrapper.unmount();
  });

  it('keeps long event and detail text inside their cells', async () => {
    vi.mocked(getAuditLog).mockResolvedValue({
      entries: [
        {
          id: 'long-1',
          timestamp: '2026-08-07T18:00:00.000Z',
          action: 'config-written',
          containerName: 'drydock',
          status: 'success',
          details: 'Updated poll interval to every six hours for the local watcher',
        },
      ],
      total: 1,
    });
    const wrapper = await mountAuditView();
    const detail = wrapper.findAll('span').find((s) => s.text().startsWith('Updated poll'));
    expect(detail?.classes()).toContain('max-w-full');
    const action = wrapper.get('[data-test="audit-event-label"]');
    expect(action.classes()).toContain('truncate');
    expect(action.attributes('title')).toBe('Configuration Written');
    wrapper.unmount();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockRoute.query = {};
    mockGetAuditLog.mockResolvedValue({ entries: [], total: 0, page: 1, limit: 50 });
  });

  it.each(['group-policy-set', 'group-policy-cleared'])(
    'labels the target of %s as a group in the detail panel',
    async (action) => {
      setI18nLocale('en');
      const entry = makeEntry({
        action,
        containerName: 'payments',
        details: '{"group":"payments"}',
      });
      mockGetAuditLog.mockResolvedValue({ entries: [entry], total: 1, page: 1, limit: 50 });
      const wrapper = await mountAuditView();
      try {
        await wrapper.get('.row-click-first').trigger('click');
        const content = wrapper.get('.detail-content').text();
        expect(content).toContain('Group');
        expect(content).not.toContain('Container');
        expect(content).toContain('payments');
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each([
    ['ar', 'انتهت فترة الانتظار'],
    ['de', 'Reifezeit abgelaufen'],
    ['es', 'Periodo de maduración completado'],
    ['fr', 'Période de maturation écoulée'],
    ['it', 'Periodo di maturazione completato'],
    ['ja', '待機期間が終了'],
    ['ko', '대기 기간 종료'],
    ['nl', 'Wachttijd verstreken'],
    ['pl', 'Okres oczekiwania zakończony'],
    ['pt-BR', 'Período de maturação concluído'],
    ['ru', 'Период ожидания завершён'],
    ['tr', 'Bekleme süresi doldu'],
    ['uk', 'Період очікування завершено'],
    ['vi', 'Đã hết thời gian chờ'],
    ['zh-CN', '等待期已结束'],
    ['zh-TW', '等待期已結束'],
  ] as const)(
    'updates maturity captions in %s while preserving selected audit data',
    async (locale, expected) => {
      setI18nLocale('en');
      const entry = makeEntry({
        action: 'maturity-cleared',
        containerName: 'Maturity Cleared',
        details: 'Maturity Cleared: custom diagnostic',
      });
      mockGetAuditLog.mockResolvedValue({ entries: [entry], total: 1, page: 1, limit: 50 });
      const wrapper = await mountAuditView();
      try {
        await wrapper.get('.row-click-first').trigger('click');
        expect(wrapper.get('.detail-header .truncate').text()).toBe('Maturity Cleared');
        setI18nLocale(locale);
        await nextTick();
        expect(wrapper.get('.detail-header .truncate').text()).toBe(expected);
        expect(wrapper.get('.data-table-row').text()).toContain(expected);
        expect(wrapper.get('.detail-content').text()).toContain(entry.details);
        expect(wrapper.text()).toContain(entry.containerName);
        expect(wrapper.get('.data-table').attributes('data-selected-key')).toBe(entry.id);
        expect(entry.action).toBe('maturity-cleared');
        expect(mockGetAuditLog).toHaveBeenCalledOnce();
      } finally {
        wrapper.unmount();
        setI18nLocale('en');
      }
    },
  );

  describe('loading skeleton', () => {
    it('shows noninteractive placeholders and a localized status until the service settles', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof getAuditLog>>>();
      vi.mocked(getAuditLog).mockReturnValueOnce(pending.promise);
      const previousLocale = i18n.global.locale.value;
      i18n.global.locale.value = 'fr';
      const wrapper = await mountAuditView();
      try {
        const loading = wrapper.get('[data-test="audit-loading"]');
        expect(loading.attributes('aria-busy')).toBe('true');
        expect(wrapper.get('[role="status"]').text()).toBe("Chargement du log d'audit...");
        expect(loading.get('[aria-hidden="true"]').attributes('aria-hidden')).toBe('true');
        expect(loading.get('[data-layout]').attributes('data-layout')).toBe('table');
        expect(loading.findAll('[data-test="audit-loading-entry"]')).toHaveLength(6);
        expect(loading.findAll('.dd-bg-elevated')).toHaveLength(30);
        expect(
          loading.findAll('button, a, input, select, [tabindex], [role="button"]'),
        ).toHaveLength(0);
        expect(loading.findAll('[class*="animate-"], [class*="transition-"]')).toHaveLength(0);
        expect(wrapper.find('.empty-state').exists()).toBe(false);
        expect(wrapper.find('.data-table').exists()).toBe(false);
        expect(getAuditLog).toHaveBeenCalledExactlyOnceWith({ page: 1, limit: 50 });
        pending.resolve({ entries: [makeEntry()], total: 1, page: 1, limit: 50 });
        await flushPromises();
        expect(wrapper.find('[data-test="audit-loading"]').exists()).toBe(false);
        expect(wrapper.find('[role="status"]').exists()).toBe(false);
        expect(wrapper.get('.data-table').text()).toContain('nginx');
        expect(getAuditLog).toHaveBeenCalledOnce();
      } finally {
        pending.resolve({ entries: [], total: 0, page: 1, limit: 50 });
        wrapper.unmount();
        i18n.global.locale.value = previousLocale;
      }
    });

    it.each(['empty', 'error'] as const)(
      'removes the busy placeholders on %s settlement',
      async (outcome) => {
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof getAuditLog>>>();
        vi.mocked(getAuditLog).mockReturnValueOnce(pending.promise);
        const wrapper = await mountAuditView();
        try {
          expect(wrapper.get('[data-test="audit-loading"]').attributes('aria-busy')).toBe('true');
          if (outcome === 'error') pending.reject(new Error('Service unavailable'));
          else pending.resolve({ entries: [], total: 0, page: 1, limit: 50 });
          await flushPromises();
          expect(wrapper.find('[data-test="audit-loading"]').exists()).toBe(false);
          expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false);
          expect(wrapper.find('[role="status"]').exists()).toBe(false);
          expect(wrapper.find('.empty-state').exists()).toBe(outcome === 'empty');
          expect(wrapper.find('[data-test="audit-retry"]').exists()).toBe(outcome === 'error');
          expect(wrapper.text().includes(i18n.global.t('auditView.loadError'))).toBe(
            outcome === 'error',
          );
          expect(getAuditLog).toHaveBeenCalledOnce();
        } finally {
          pending.resolve({ entries: [], total: 0, page: 1, limit: 50 });
          wrapper.unmount();
        }
      },
    );

    it.each(['success', 'failure'])(
      'ignores an earlier %s once the filter changes',
      async (outcome) => {
        const stale = Promise.withResolvers<Awaited<ReturnType<typeof getAuditLog>>>();
        vi.mocked(getAuditLog).mockReturnValueOnce(stale.promise);
        mockGetAuditLog.mockResolvedValue({
          entries: [makeEntry({ containerName: 'redis' })],
          total: 1,
        });
        const wrapper = await mountAuditView();
        try {
          await wrapper.get('input[name="container-name"]').setValue('redis');
          await flushPromises();
          expect(wrapper.get('.data-table').text()).toContain('redis');
          if (outcome === 'failure') stale.reject(new Error('old filter'));
          else stale.resolve({ entries: [], total: 0, page: 1, limit: 50 });
          await flushPromises();
          expect(wrapper.find('[role="alert"]').exists()).toBe(false);
          expect(wrapper.get('.data-table').text()).toContain('redis');
        } finally {
          wrapper.unmount();
        }
      },
    );

    it('retries a failed page with its filters and clears a local miss beside the filter bar', async () => {
      mockRoute.query = { q: 'missing', action: 'update-failed' };
      mockGetAuditLog.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue({
        entries: [makeEntry({ action: 'update-failed' })],
        total: 1,
        retentionDays: 14,
      });
      const wrapper = await mountAuditView();
      try {
        await wrapper.get('[data-test="audit-retry"]').trigger('click');
        await flushPromises();
        expect(mockGetAuditLog).toHaveBeenLastCalledWith({
          page: 1,
          limit: 50,
          action: 'update-failed',
        });
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
        expect(wrapper.html().indexOf('empty-state')).toBeLessThan(
          wrapper.html().indexOf('audit-retention'),
        );
        await wrapper.get('.clear-empty').trigger('click');
        await flushPromises();
        expect(wrapper.get('.data-table').text()).toContain('nginx');
      } finally {
        wrapper.unmount();
      }
    });

    it('follows the saved mode and available content width without fetching again', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof getAuditLog>>>();
      vi.mocked(getAuditLog).mockReturnValueOnce(pending.promise);
      preferences.views.audit.mode = 'cards';
      const wrapper = await mountAuditCardView();
      try {
        const placeholders = () => wrapper.get('[data-test="audit-loading"] > div');
        expect(placeholders().attributes('data-layout')).toBe('cards');
        expect(placeholders().classes()).toContain(
          'grid-cols-[repeat(auto-fit,minmax(min(100%,320px),1fr))]',
        );
        expect(preferences.views.audit.mode).toBe('cards');
        await wrapper.get('.mode-table').trigger('click');
        expect(placeholders().attributes('data-layout')).toBe('table');
        const layout = wrapper.findComponent(dataViewStubs.DataViewLayout);
        layout.vm.$emit('content-width', 360);
        await nextTick();
        expect(placeholders().attributes('data-layout')).toBe('cards');
        layout.vm.$emit('content-width', 639);
        await nextTick();
        expect(placeholders().attributes('data-layout')).toBe('cards');
        layout.vm.$emit('content-width', 640);
        await nextTick();
        expect(placeholders().attributes('data-layout')).toBe('table');
        expect(preferences.views.audit.mode).toBe('table');
        expect(getAuditLog).toHaveBeenCalledOnce();
      } finally {
        pending.resolve({ entries: [], total: 0, page: 1, limit: 50 });
        wrapper.unmount();
      }
    });
  });

  describe('tableColumns (card-mode annotations)', () => {
    it('flags containerName as the card title and action as the card subtitle priority', async () => {
      const wrapper = await mountAuditView();
      const vm = wrapper.vm as any;
      const containerNameCol = vm.tableColumns.find((c: any) => c.key === 'containerName');
      const actionCol = vm.tableColumns.find((c: any) => c.key === 'action');
      expect(containerNameCol.cardTitle).toBe(true);
      expect(actionCol.cardPriority).toBe(1);
    });
  });

  describe('column picker', () => {
    it('tableColumns keys match VIEW_TABLE_COLUMN_KEYS.audit (schema/view sync guard)', async () => {
      const wrapper = await mountAuditView();
      const vm = wrapper.vm as any;
      const keys = new Set(vm.tableColumns.map((c: any) => c.key));
      expect(keys).toEqual(new Set(VIEW_TABLE_COLUMN_KEYS.audit));
    });

    it('marks the containerName column as required', async () => {
      const wrapper = await mountAuditView();
      const vm = wrapper.vm as any;
      const containerNameCol = vm.tableColumns.find((c: any) => c.key === 'containerName');
      expect(containerNameCol.required).toBe(true);
    });

    it('renders the column picker in the filter bar', async () => {
      const wrapper = await mountAuditView();
      expect(wrapper.find('[data-test="data-table-column-picker"]').exists()).toBe(true);
    });

    it('toggling a column via the picker removes its header from the table', async () => {
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 1 });
      const wrapper = await mountAuditView();
      expect(wrapper.find('[data-col-key="details"]').exists()).toBe(true);

      await wrapper.find('[data-test="column-picker-toggle-details"]').trigger('click');
      await nextTick();

      expect(wrapper.find('[data-col-key="details"]').exists()).toBe(false);
    });

    it('toggling a column via the picker persists the key to preferences.views.audit.hiddenColumns', async () => {
      const wrapper = await mountAuditView();

      await wrapper.find('[data-test="column-picker-toggle-details"]').trigger('click');
      await nextTick();

      expect(preferences.views.audit.hiddenColumns).toContain('details');
    });
  });

  describe('routing', () => {
    it.each(BACKEND_AUDIT_ACTIONS)(
      'retains the backend action %s from a shared URL',
      async (action) => {
        mockRoute.query = { action, page: '2' };
        const wrapper = await mountAuditView();
        try {
          expect(mockGetAuditLog).toHaveBeenCalledExactlyOnceWith({ page: 2, limit: 50, action });
        } finally {
          wrapper.unmount();
        }
      },
    );

    it('retains supported mixed actions, deduplicates them and rejects unknown URL actions', async () => {
      mockRoute.query = {
        actions: 'maturity-cleared,container-unhealthy,maturity-cleared,unknown-action',
        page: '3',
      };
      const wrapper = await mountAuditView();
      try {
        expect(mockGetAuditLog).toHaveBeenCalledExactlyOnceWith({
          page: 3,
          limit: 50,
          actions: ['maturity-cleared', 'container-unhealthy'],
        });
      } finally {
        wrapper.unmount();
      }
    });

    it('loads using route query values for view, page, action, and search', async () => {
      mockRoute.query = {
        page: '2',
        action: 'update-failed',
        q: 'redis',
      };
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'e1', action: 'update-failed', containerName: 'redis-main' }),
          makeEntry({ id: 'e2', action: 'update-failed', containerName: 'nginx' }),
        ],
        total: 120,
      });

      const wrapper = await mountAuditView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 2,
        limit: 50,
        action: 'update-failed',
      });
      expect((wrapper.find('input').element as HTMLInputElement).value).toBe('redis');
      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('Update Failed');
    });

    it('falls back to safe defaults for invalid query values', async () => {
      mockRoute.query = {
        view: 'timeline',
        page: 'not-a-number',
        action: 'unknown-action',
      };
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 1 });

      const wrapper = await mountAuditView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
      });
      expect(wrapper.find('.data-table').exists()).toBe(true);
      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('All events');
    });

    it('accepts security-alert as a valid action filter from route query', async () => {
      mockRoute.query = {
        action: 'security-alert',
      };
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ action: 'security-alert', status: 'error' })],
        total: 1,
      });

      const wrapper = await mountAuditView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        action: 'security-alert',
      });
      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('Security Alert');
    });

    it('accepts container-update as a valid action filter from route query', async () => {
      mockRoute.query = {
        action: 'container-update',
      };
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ action: 'container-update' })],
        total: 1,
      });

      const wrapper = await mountAuditView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        action: 'container-update',
      });
      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('Container Update');
    });

    it('accepts notification-delivery-failed as a valid action filter from route query', async () => {
      mockRoute.query = {
        action: 'notification-delivery-failed',
      };
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ action: 'notification-delivery-failed', status: 'error' })],
        total: 1,
      });

      const wrapper = await mountAuditView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        action: 'notification-delivery-failed',
      });
      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain(
        'Notification Delivery Failed',
      );
    });

    it('loads using route query date range filters', async () => {
      mockRoute.query = {
        from: '2026-01-01',
        to: '2026-01-31',
      };
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry()],
        total: 1,
      });

      const wrapper = await mountAuditView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        from: new Date(2026, 0, 1, 0, 0, 0, 0).toISOString(),
        to: new Date(2026, 0, 31, 23, 59, 59, 999).toISOString(),
      });
      expect((wrapper.find('input[name="from-date"]').element as HTMLInputElement).value).toBe(
        '2026-01-01',
      );
      expect((wrapper.find('input[name="to-date"]').element as HTMLInputElement).value).toBe(
        '2026-01-31',
      );
    });

    it('loads using route query container filter', async () => {
      mockRoute.query = {
        container: 'redis-main',
      };
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ containerName: 'redis-main' })],
        total: 1,
      });

      const wrapper = await mountAuditView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        container: 'redis-main',
      });
      expect((wrapper.find('input[name="container-name"]').element as HTMLInputElement).value).toBe(
        'redis-main',
      );
    });

    it('caps long target names and version ranges in the table view', async () => {
      const longContainerName = 'redis-main-with-an-extra-long-identifier-that-should-truncate';
      const fromVersion = '1.0.0-build-20260101-abcdef';
      const toVersion = '2.0.0-build-20260401-fedcba';
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({
            containerName: longContainerName,
            fromVersion,
            toVersion,
          }),
        ],
        total: 1,
      });

      const wrapper = await mountAuditView();

      const target = wrapper
        .findAll('span')
        .find(
          (candidate) =>
            candidate.text().trim() === longContainerName &&
            candidate.classes().includes('max-w-[220px]'),
        );
      expect(target).toBeDefined();
      expect(target?.classes()).toContain('truncate');

      const version = wrapper
        .findAll('span')
        .find(
          (candidate) =>
            candidate.text().includes(fromVersion) &&
            candidate.text().includes(toVersion) &&
            candidate.classes().includes('max-w-[220px]'),
        );
      expect(version).toBeDefined();
      expect(version?.classes()).toContain('truncate');
    });
  });

  describe('filtering', () => {
    it.each([
      ['fr', 'Conteneur défaillant', 'Échec d’authentification par clé API'],
      ['ar', 'حاوية غير سليمة', 'فشلت المصادقة بمفتاح API'],
    ] as const)(
      'changes filter captions in %s without changing the request identities',
      async (locale, unhealthy, authFailed) => {
        setI18nLocale('en');
        mockRoute.query = { action: 'container-unhealthy', page: '2' };
        const entry = makeEntry({
          action: 'container-unhealthy',
          containerName: 'Container Unhealthy',
          details: 'upstream diagnostic stays verbatim',
        });
        mockGetAuditLog.mockResolvedValue({ entries: [entry], total: 120, page: 2, limit: 50 });
        const wrapper = await mountAuditView();
        try {
          expect
            .soft(mockGetAuditLog)
            .toHaveBeenCalledExactlyOnceWith({ page: 2, limit: 50, action: 'container-unhealthy' });
          await wrapper.get('.row-click-first').trigger('click');
          setI18nLocale(locale);
          await nextTick();
          expect.soft(wrapper.get('[aria-haspopup="listbox"]').text()).toContain(unhealthy);
          expect.soft(wrapper.get('.detail-header .truncate').text()).toBe(unhealthy);
          expect(wrapper.get('.detail-content').text()).toContain(entry.details);
          expect(wrapper.text()).toContain(entry.containerName);
          expect(mockGetAuditLog).toHaveBeenCalledOnce();
          await wrapper.get('[aria-haspopup="listbox"]').trigger('click');
          const option = wrapper
            .findAll('[role="option"]')
            .find((item) => item.text() === authFailed);
          expect(option).toBeDefined();
          await option!.trigger('click');
          await flushPromises();
          expect(mockGetAuditLog).toHaveBeenLastCalledWith({
            page: 1,
            limit: 50,
            actions: ['container-unhealthy', 'api-key-auth-failed'],
          });
        } finally {
          wrapper.unmount();
          setI18nLocale('en');
        }
      },
    );

    it.each(BACKEND_AUDIT_ACTIONS)(
      'offers the backend action %s and sends its untranslated identity',
      async (action) => {
        const wrapper = await mountAuditView();
        try {
          await wrapper.get('[aria-haspopup="listbox"]').trigger('click');
          const label = i18n.global.te(`auditView.actions.${action}`)
            ? i18n.global.t(`auditView.actions.${action}`)
            : action
                .split('-')
                .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
                .join(' ');
          const option = wrapper.findAll('[role="option"]').find((item) => item.text() === label);
          expect(option, action).toBeDefined();
          await option!.trigger('click');
          await flushPromises();
          expect(mockGetAuditLog).toHaveBeenLastCalledWith({ page: 1, limit: 50, action });
          expect(mockGetAuditLog).toHaveBeenCalledTimes(2);
        } finally {
          wrapper.unmount();
        }
      },
    );

    it('filters table rows by search query', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'e1', containerName: 'nginx-prod', action: 'update-applied' }),
          makeEntry({
            id: 'e2',
            containerName: 'redis-cache',
            action: 'update-failed',
            details: 'connection timeout',
            status: 'error',
          }),
        ],
        total: 2,
      });
      const wrapper = await mountAuditView();

      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('2');

      await wrapper.find('input').setValue('redis');
      await flushPromises();
      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');

      await wrapper.find('input').setValue('timeout');
      await flushPromises();
      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
    });

    it('refetches data when action filter changes', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry()],
        total: 1,
      });
      const wrapper = await mountAuditView();

      // Open the picker
      await wrapper.get('[aria-haspopup="listbox"]').trigger('click');
      await flushPromises();

      // Click the "Update Failed" option
      const options = wrapper.findAll('[role="option"]');
      const updateFailedOption = options.find((o) => o.text().includes('Update Failed'));
      expect(updateFailedOption).toBeDefined();
      await updateFailedOption!.trigger('click');
      await flushPromises();

      expect(mockGetAuditLog).toHaveBeenCalledTimes(2);
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({
        page: 1,
        limit: 50,
        action: 'update-failed',
      });
    });

    it('refetches data when date range filters change', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry()],
        total: 1,
      });
      const wrapper = await mountAuditView();

      const fromInput = wrapper.find('input[name="from-date"]');
      const toInput = wrapper.find('input[name="to-date"]');
      expect(fromInput.exists()).toBe(true);
      expect(toInput.exists()).toBe(true);

      await fromInput.setValue('2026-01-01');
      await flushPromises();
      await toInput.setValue('2026-01-31');
      await flushPromises();

      expect(mockGetAuditLog).toHaveBeenLastCalledWith({
        page: 1,
        limit: 50,
        from: new Date(2026, 0, 1, 0, 0, 0, 0).toISOString(),
        to: new Date(2026, 0, 31, 23, 59, 59, 999).toISOString(),
      });
    });

    it('does not send a request for a range that ends before it starts, and says why', async () => {
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 1 });
      const wrapper = await mountAuditView();
      mockGetAuditLog.mockClear();

      await wrapper.find('input[name="from-date"]').setValue('2026-02-10');
      await flushPromises();
      await wrapper.find('input[name="to-date"]').setValue('2026-02-01');
      await flushPromises();

      expect(wrapper.text()).toContain('The start date is after the end date');
      expect(mockGetAuditLog).toHaveBeenCalledTimes(1);
      expect(mockGetAuditLog).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: new Date(2026, 1, 10, 0, 0, 0, 0).toISOString() }),
      );
    });

    it('does not export a backwards range', async () => {
      mockRoute.query = { from: '2026-02-10', to: '2026-02-01' };
      mockGetAuditLog.mockResolvedValue({ entries: [], total: 0 });
      const wrapper = await mountAuditView();

      await wrapper.get('[data-test="audit-export-csv"]').trigger('click');
      await flushPromises();

      expect(exportAuditLog).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain('The start date is after the end date');
    });

    it('goes back to page 1 when a filter changes while on a later page', async () => {
      mockRoute.query = { page: '3' };
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 500 });
      const wrapper = await mountAuditView();
      expect(mockGetAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3 }));

      await wrapper.find('input[name="actor"]').setValue('alice');
      await flushPromises();
      expect(mockGetAuditLog).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 1, actor: 'alice' }),
      );

      mockGetAuditLog.mockClear();
      await wrapper.find('input[name="container-name"]').setValue('redis');
      await flushPromises();
      expect(mockGetAuditLog).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 1, actor: 'alice', container: 'redis' }),
      );
    });

    it('shows how long entries are kept once the list says', async () => {
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 1, retentionDays: 90 });
      const wrapper = await mountAuditView();
      expect(wrapper.get('[data-test="audit-retention"]').text()).toBe(
        'Audit entries are kept for 90 days',
      );
    });

    it('shows no retention note when the server did not report one', async () => {
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 1 });
      const wrapper = await mountAuditView();
      expect(wrapper.find('[data-test="audit-retention"]').exists()).toBe(false);
    });

    it('refetches data when container filter changes', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry()],
        total: 1,
      });
      const wrapper = await mountAuditView();

      const containerInput = wrapper.find('input[name="container-name"]');
      expect(containerInput.exists()).toBe(true);

      await containerInput.setValue('redis');
      await flushPromises();

      expect(mockGetAuditLog).toHaveBeenLastCalledWith({
        page: 1,
        limit: 50,
        container: 'redis',
      });
    });

    it('clears filters and resets pagination to page 1', async () => {
      mockRoute.query = { page: '2', action: 'update-failed', q: 'nginx', container: 'redis' };
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ action: 'update-failed' })],
        total: 120,
      });
      const wrapper = await mountAuditView();

      const clearButton = wrapper.findAll('button').find((button) => button.text() === 'Clear');
      expect(clearButton).toBeDefined();
      await clearButton?.trigger('click');
      await flushPromises();

      expect((wrapper.find('input').element as HTMLInputElement).value).toBe('');
      expect((wrapper.find('input[name="container-name"]').element as HTMLInputElement).value).toBe(
        '',
      );
      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('All events');
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({
        page: 1,
        limit: 50,
      });
    });
  });

  describe('actor', () => {
    it('shows the actor, and System for an automated entry', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ id: 'a', actor: 'alice' }), makeEntry({ id: 'b' })],
        total: 2,
      });
      const wrapper = await mountAuditView();
      const rows = wrapper.findAll('.data-table-row');
      expect(rows[0].text()).toContain('alice');
      expect(rows[1].text()).toContain('System');
      expect(wrapper.find('.dt-header[data-col-key="actor"]').text()).toBe('Actor');
    });

    it('shows the actor in the detail panel, defaulting to System', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ actor: 'alice' }), makeEntry({ id: 'b' })],
        total: 2,
      });
      const wrapper = await mountAuditView();
      await wrapper.get('.row-click-first').trigger('click');
      expect(wrapper.get('.detail-content').text()).toContain('alice');
      await wrapper.get('.row-click-second').trigger('click');
      expect(wrapper.get('.detail-content').text()).toContain('System');
    });

    it('sends the actor filter to the service, trimmed, and refetches on change', async () => {
      const wrapper = await mountAuditView();
      await wrapper.get('input[name="actor"]').setValue('  alice ');
      await flushPromises();
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({ page: 1, limit: 50, actor: 'alice' });
    });

    it('does not send a whitespace-only actor filter', async () => {
      const wrapper = await mountAuditView();
      await wrapper.get('input[name="actor"]').setValue('   ');
      await flushPromises();
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({ page: 1, limit: 50 });
    });

    it('initializes the actor filter from the route query and clears it with the other filters', async () => {
      mockRoute.query = { actor: ' bob ' };
      const wrapper = await mountAuditView();
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({ page: 1, limit: 50, actor: 'bob' });
      expect((wrapper.get('input[name="actor"]').element as HTMLInputElement).value).toBe('bob');

      const clearButton = wrapper.findAll('button').find((button) => button.text() === 'Clear');
      await clearButton?.trigger('click');
      await flushPromises();
      expect((wrapper.get('input[name="actor"]').element as HTMLInputElement).value).toBe('');
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({ page: 1, limit: 50 });
    });
  });

  describe('export', () => {
    it.each([
      ['csv', 'audit-export-csv', 'Export CSV'],
      ['json', 'audit-export-json', 'Export JSON'],
    ] as const)(
      'exports %s with the active server-side filters and saves the file',
      async (format, testId, label) => {
        mockRoute.query = { actor: 'alice', container: 'web', action: 'update-failed' };
        vi.mocked(exportAuditLog).mockResolvedValue({ filename: `audit.${format}`, text: 'body' });
        const wrapper = await mountAuditView();
        const button = wrapper.get(`[data-test="${testId}"]`);
        expect(button.text()).toBe(label);

        await button.trigger('click');
        await flushPromises();

        expect(exportAuditLog).toHaveBeenCalledWith(format, {
          action: 'update-failed',
          container: 'web',
          actor: 'alice',
        });
        expect(downloadTextFile).toHaveBeenCalledWith(`audit.${format}`, 'body');
        expect(wrapper.text()).not.toContain('Failed to export audit log');
      },
    );

    it('shows an error when the export request fails', async () => {
      vi.mocked(exportAuditLog).mockRejectedValue(new Error('nope'));
      const wrapper = await mountAuditView();
      await wrapper.get('[data-test="audit-export-csv"]').trigger('click');
      await flushPromises();
      expect(wrapper.text()).toContain('Failed to export audit log');
      expect(downloadTextFile).not.toHaveBeenCalled();
    });

    it('shows an error when the browser cannot save the file', async () => {
      vi.mocked(exportAuditLog).mockResolvedValue({ filename: 'a.csv', text: 'x' });
      vi.mocked(downloadTextFile).mockReturnValueOnce(false);
      const wrapper = await mountAuditView();
      await wrapper.get('[data-test="audit-export-json"]').trigger('click');
      await flushPromises();
      expect(wrapper.text()).toContain('Failed to export audit log');
    });

    it('ignores a second click while an export is running', async () => {
      const pending = Promise.withResolvers<{ filename: string; text: string }>();
      vi.mocked(exportAuditLog).mockReturnValue(pending.promise);
      const wrapper = await mountAuditView();
      const button = wrapper.get('[data-test="audit-export-csv"]');
      await button.trigger('click');
      await button.trigger('click');
      expect(exportAuditLog).toHaveBeenCalledTimes(1);
      expect(button.attributes('disabled')).toBeDefined();
      pending.resolve({ filename: 'a.csv', text: 'x' });
      await flushPromises();
      expect(button.attributes('disabled')).toBeUndefined();
    });
  });

  describe('page-scoped search count', () => {
    function filterBarProps(wrapper: any) {
      return wrapper.findComponent(auditFilterBarStub as any);
    }

    it('counts against the server total with no count label when there is no search', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'e1', containerName: 'nginx' }),
          makeEntry({ id: 'e2', containerName: 'redis' }),
        ],
        total: 500,
      });

      const wrapper = await mountAuditView();

      const bar = filterBarProps(wrapper);
      expect(bar.props('totalCount')).toBe(500);
      expect(bar.props('countLabel')).toBeUndefined();
    });

    it('counts against the page with the onThisPage label while searching (regression guard)', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'e1', containerName: 'nginx-prod' }),
          makeEntry({ id: 'e2', containerName: 'redis-cache' }),
        ],
        total: 500,
      });

      const wrapper = await mountAuditView();

      await wrapper.find('input').setValue('redis');
      await flushPromises();

      const bar = filterBarProps(wrapper);
      // The page has 2 entries loaded; the server total is 500. A search must count
      // against the page (2), never the server total (500).
      expect(bar.props('totalCount')).toBe(2);
      expect(bar.props('countLabel')).toBe('on this page');
    });

    it('treats a whitespace-only query as no search', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'e1', containerName: 'nginx' }),
          makeEntry({ id: 'e2', containerName: 'redis' }),
        ],
        total: 500,
      });

      const wrapper = await mountAuditView();

      await wrapper.find('input').setValue('   ');
      await flushPromises();

      const bar = filterBarProps(wrapper);
      expect(bar.props('totalCount')).toBe(500);
      expect(bar.props('countLabel')).toBeUndefined();
      // Whitespace must not filter rows or count as an active filter either.
      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('2');
      expect(bar.props('activeFilterCount')).toBe(0);
    });

    it('counts local matches on each server-filtered page and restores the server total', async () => {
      const action = 'update-applied';
      mockRoute.query = { action };
      mockGetAuditLog
        .mockResolvedValueOnce({
          entries: [
            makeEntry({ id: 'e1', containerName: 'redis-primary', action }),
            makeEntry({ id: 'e2', containerName: 'redis-cache', action }),
            ...Array.from({ length: 48 }, (_, index) =>
              makeEntry({ id: `nginx-${index}`, containerName: `nginx-${index}`, action }),
            ),
          ],
          total: 52,
        })
        .mockResolvedValueOnce({
          entries: [
            makeEntry({ id: 'e51', containerName: 'redis-replica', action }),
            makeEntry({ id: 'e52', containerName: 'postgres', action }),
          ],
          total: 52,
        });

      const wrapper = await mountAuditView();
      try {
        const search = wrapper.get('input[type="text"]');
        const bar = filterBarProps(wrapper);
        const visibleRows = () => wrapper.findAll('.data-table-row').map((row) => row.text());
        await search.setValue('redis');
        await flushPromises();

        expect(bar.props()).toMatchObject({
          filteredCount: 2,
          totalCount: 50,
          countLabel: i18n.global.t('auditView.onThisPage'),
          activeFilterCount: 2,
        });
        expect(visibleRows()).toEqual([
          expect.stringContaining('redis-primary'),
          expect.stringContaining('redis-cache'),
        ]);
        expect(mockGetAuditLog.mock.calls).toEqual([[{ page: 1, limit: 50, action }]]);

        await findButtonByIcon(wrapper, 'chevron-right')!.trigger('click');
        await flushPromises();

        expect(bar.props()).toMatchObject({
          filteredCount: 1,
          totalCount: 2,
          countLabel: i18n.global.t('auditView.onThisPage'),
          activeFilterCount: 2,
        });
        expect(visibleRows()).toEqual([expect.stringContaining('redis-replica')]);
        expect(mockGetAuditLog.mock.calls).toEqual([
          [{ page: 1, limit: 50, action }],
          [{ page: 2, limit: 50, action }],
        ]);

        await search.setValue('');
        await flushPromises();

        expect(bar.props()).toMatchObject({
          filteredCount: 2,
          totalCount: 52,
          countLabel: undefined,
          activeFilterCount: 1,
        });
        expect(visibleRows()).toEqual([
          expect.stringContaining('redis-replica'),
          expect.stringContaining('postgres'),
        ]);
        expect(mockGetAuditLog).toHaveBeenCalledTimes(2);
      } finally {
        wrapper.unmount();
      }
    });
  });

  describe('multiselect event filter', () => {
    beforeEach(() => {
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 1 });
    });

    async function openPicker(wrapper: any) {
      await wrapper.get('[aria-haspopup="listbox"]').trigger('click');
      await flushPromises();
    }

    async function clickOption(wrapper: any, labelText: string) {
      const option = wrapper
        .findAll('[role="option"]')
        .find((o: any) => o.text().includes(labelText));
      expect(option).toBeDefined();
      await option!.trigger('click');
      await flushPromises();
    }

    it('selecting two actions sends plural actions param and no singular action param', async () => {
      const wrapper = await mountAuditView();

      // Open picker and select both options in one open session (picker stays open after each toggle)
      await openPicker(wrapper);
      await clickOption(wrapper, 'Update Applied');
      // Picker is still open — select second without reopening
      await clickOption(wrapper, 'Update Failed');

      const lastCall = mockGetAuditLog.mock.calls[mockGetAuditLog.mock.calls.length - 1][0];
      expect(lastCall.actions).toEqual(['update-applied', 'update-failed']);
      expect(lastCall.action).toBeUndefined();
    });

    it('toggle removes a selected action; if one remains API reverts to singular action param', async () => {
      const wrapper = await mountAuditView();

      // Select two in one open session
      await openPicker(wrapper);
      await clickOption(wrapper, 'Update Applied');
      await clickOption(wrapper, 'Update Failed');

      // Deselect first one (picker still open)
      await clickOption(wrapper, 'Update Applied');

      const lastCall = mockGetAuditLog.mock.calls[mockGetAuditLog.mock.calls.length - 1][0];
      expect(lastCall.action).toBe('update-failed');
      expect(lastCall.actions).toBeUndefined();
    });

    it('clicking "All events" clears selections and sends no action/actions params', async () => {
      const wrapper = await mountAuditView();

      // Select two in one open session, then clear
      await openPicker(wrapper);
      await clickOption(wrapper, 'Update Applied');
      await clickOption(wrapper, 'Update Failed');
      await clickOption(wrapper, 'All events');

      const lastCall = mockGetAuditLog.mock.calls[mockGetAuditLog.mock.calls.length - 1][0];
      expect(lastCall.action).toBeUndefined();
      expect(lastCall.actions).toBeUndefined();
      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('All events');
    });

    it('route query ?actions=update-applied,update-failed initializes two-selection state', async () => {
      mockRoute.query = { actions: 'update-applied,update-failed' };
      const wrapper = await mountAuditView();

      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('2 events selected');
      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        actions: ['update-applied', 'update-failed'],
      });

      // Open picker and verify both show check icon
      await openPicker(wrapper);
      const options = wrapper.findAll('[role="option"]');
      const appliedOption = options.find((o: any) => o.text().includes('Update Applied'));
      const failedOption = options.find((o: any) => o.text().includes('Update Failed'));
      expect(appliedOption?.find('.app-icon-stub').attributes('data-icon')).toBe('check');
      expect(failedOption?.find('.app-icon-stub').attributes('data-icon')).toBe('check');
    });

    it('route query ?actions= filters out invalid actions', async () => {
      mockRoute.query = { actions: 'update-applied,bogus,update-failed' };
      const wrapper = await mountAuditView();

      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('2 events selected');
      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        actions: ['update-applied', 'update-failed'],
      });
    });

    it('route query ?actions= deduplicates repeated values', async () => {
      mockRoute.query = { actions: 'update-applied,update-applied' };
      const wrapper = await mountAuditView();

      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('Update Applied');
      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        action: 'update-applied',
      });
    });

    it('legacy ?action= query produces single-element selection and uses singular API param', async () => {
      mockRoute.query = { action: 'update-failed' };
      const wrapper = await mountAuditView();

      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('Update Failed');
      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        action: 'update-failed',
      });
    });

    it('?actions= wins when both ?actions= and ?action= are present', async () => {
      mockRoute.query = { actions: 'update-applied,update-failed', action: 'rollback' };
      const wrapper = await mountAuditView();

      expect(wrapper.get('[aria-haspopup="listbox"]').text()).toContain('2 events selected');
      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        actions: ['update-applied', 'update-failed'],
      });
    });

    it('toggling a filter resets page to 1', async () => {
      mockRoute.query = { page: '3' };
      const wrapper = await mountAuditView();

      await openPicker(wrapper);
      await clickOption(wrapper, 'Update Applied');

      const lastCall = mockGetAuditLog.mock.calls[mockGetAuditLog.mock.calls.length - 1][0];
      expect(lastCall.page).toBe(1);
    });

    it('outside click closes the dropdown', async () => {
      const wrapper = await mountAuditView();

      await openPicker(wrapper);
      expect(wrapper.find('[role="listbox"]').exists()).toBe(true);

      document.body.dispatchEvent(new Event('click', { bubbles: true }));
      await flushPromises();

      expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
    });
  });

  describe('pagination', () => {
    it('loads next and previous pages with pagination controls', async () => {
      mockGetAuditLog
        .mockResolvedValueOnce({
          entries: [makeEntry({ id: 'e1' })],
          total: 120,
        })
        .mockResolvedValueOnce({
          entries: [makeEntry({ id: 'e2', containerName: 'redis' })],
          total: 120,
        })
        .mockResolvedValueOnce({
          entries: [makeEntry({ id: 'e3', containerName: 'postgres' })],
          total: 120,
        });

      const wrapper = await mountAuditView();

      expect(wrapper.text()).toContain('Page 1 of 3 (120 entries)');

      const nextButton = findButtonByIcon(wrapper, 'chevron-right');
      expect(nextButton).toBeDefined();
      await nextButton?.trigger('click');
      await flushPromises();

      expect(mockGetAuditLog).toHaveBeenLastCalledWith({
        page: 2,
        limit: 50,
      });
      expect(wrapper.text()).toContain('Page 2 of 3 (120 entries)');

      const prevButton = findButtonByIcon(wrapper, 'chevron-left');
      expect(prevButton).toBeDefined();
      await prevButton?.trigger('click');
      await flushPromises();

      expect(mockGetAuditLog).toHaveBeenLastCalledWith({
        page: 1,
        limit: 50,
      });
      expect(wrapper.text()).toContain('Page 1 of 3 (120 entries)');
    });

    it('disables next button on the last page', async () => {
      mockRoute.query = { page: '3' };
      mockGetAuditLog.mockResolvedValue({
        entries: [makeEntry({ id: 'e3' })],
        total: 120,
      });
      const wrapper = await mountAuditView();

      const nextButton = findButtonByIcon(wrapper, 'chevron-right');
      expect(nextButton?.attributes('disabled')).toBeDefined();
    });
  });

  describe('detail panel interactions', () => {
    it('opens detail panel from table row click and clears selection on close', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'e1', containerName: 'nginx' }),
          makeEntry({ id: 'e2', containerName: 'redis', action: 'update-failed', status: 'error' }),
        ],
        total: 2,
      });
      const wrapper = await mountAuditView();

      expect(wrapper.text()).toContain('Success');
      expect(wrapper.text()).not.toContain('success');

      await wrapper.find('.row-click-second').trigger('click');
      await flushPromises();

      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('true');
      expect(wrapper.find('.data-table').attributes('data-selected-key')).toBe('e2');
      expect(wrapper.text()).toContain('redis');
      expect(wrapper.text()).toContain('Update Failed');
      expect(wrapper.text()).toContain('Error');
      expect(wrapper.text()).not.toContain('error');

      await wrapper.find('.close-detail').trigger('click');
      await flushPromises();

      expect(wrapper.find('.detail-panel').attributes('data-open')).toBe('false');
      expect(wrapper.find('.data-table').attributes('data-selected-key')).toBe('');
    });
  });

  it('renders audit cards and wires the card-mode reflow controls', async () => {
    preferences.views.audit.mode = 'cards';
    mockGetAuditLog.mockResolvedValue({
      entries: [
        makeEntry({
          id: 'e1',
          action: 'update-applied',
          containerName: 'nginx',
          status: 'success',
          fromVersion: '1.0.0',
          toVersion: '1.1.0',
        }),
        makeEntry({
          id: 'e2',
          action: 'container-added',
          containerName: 'redis',
          status: 'info',
          fromVersion: undefined,
          toVersion: undefined,
        }),
      ],
      total: 2,
    });

    const wrapper = await mountAuditCardView();

    expect(wrapper.get('.audit-card-table').attributes('data-prefer-cards')).toBe('true');
    expect(wrapper.get('.audit-card-filter').attributes('data-mode')).toBe('cards');
    expect(wrapper.get('.audit-card-filter').attributes('data-hide-view-toggle')).toBe('false');

    const firstCard = wrapper.get('[data-card-id="e1"]');
    expect(firstCard.text()).toContain('Update Applied');
    expect(firstCard.text()).toContain('nginx');
    expect(firstCard.text()).toContain('Time');
    expect(firstCard.text()).toContain('Version');
    expect(firstCard.text()).toContain('1.0.0');
    expect(firstCard.text()).toContain('1.1.0');
    expect(firstCard.text()).toContain('Success');
    expect(firstCard.text()).not.toContain('success');

    const secondCard = wrapper.get('[data-card-id="e2"]');
    expect(secondCard.text()).toContain('Container Added');
    expect(secondCard.text()).toContain('redis');
    expect(secondCard.text()).not.toContain('Version');

    await wrapper.get('.force-card-reflow').trigger('click');
    await nextTick();
    expect(wrapper.get('.audit-card-filter').attributes('data-hide-view-toggle')).toBe('true');

    await wrapper.get('.clear-card-reflow').trigger('click');
    await nextTick();
    expect(wrapper.get('.audit-card-filter').attributes('data-hide-view-toggle')).toBe('false');
  });
});
