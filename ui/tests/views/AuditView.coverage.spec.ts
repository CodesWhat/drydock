import { flushPromises } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import { useRoute } from 'vue-router';
import { exportAuditLog, getAuditLog } from '@/services/audit';
import AuditView from '@/views/AuditView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const route = reactive({ query: {} as Record<string, unknown> });
  return { useRoute: () => route };
});

vi.mock('@/services/audit', () => ({
  getAuditLog: vi.fn(),
  exportAuditLog: vi.fn(),
}));

vi.mock('@/utils/download-text', () => ({
  downloadTextFile: vi.fn(() => true),
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({ isMobile: { value: false } }),
}));

const mockGetAuditLog = getAuditLog as ReturnType<typeof vi.fn>;
const mockExportAuditLog = exportAuditLog as ReturnType<typeof vi.fn>;
const route = useRoute() as unknown as { query: Record<string, unknown> };
const mountedWrappers: Array<{ unmount: () => void }> = [];

/** Table stub that renders every cell and card slot for each row. */
const richTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey', 'hiddenColumnKeys'],
  emits: ['row-click', 'update:cardReflowForced'],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0">
      <article v-for="row in rows" :key="row.id" class="row" :data-row-id="row.id">
        <button class="open" @click="$emit('row-click', row)">open</button>
        <div class="cell-status"><slot name="cell-status" :row="row" /></div>
        <div class="cell-details"><slot name="cell-details" :row="row" /></div>
        <div class="card"><slot name="card" :row="row" /></div>
      </article>
    </div>
  `,
});

function makeEntry(overrides: Record<string, any> = {}) {
  return {
    id: 'e1',
    timestamp: '2026-01-10T11:22:33.000Z',
    action: 'update-applied',
    containerName: 'nginx',
    status: 'success',
    ...overrides,
  };
}

async function mountView() {
  const wrapper = mountWithPlugins(AuditView, {
    global: { stubs: { ...dataViewStubs, DataTable: richTableStub } },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

describe('AuditView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    route.query = {};
    mockGetAuditLog.mockResolvedValue({ entries: [], total: 0 });
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
  });

  describe('query parsing', () => {
    it('uses the first value of a repeated query parameter', async () => {
      route.query = { page: ['4', '5'] };
      await mountView();

      expect(mockGetAuditLog).toHaveBeenCalledWith({ page: 4, limit: 50 });
    });

    it('trims an ISO timestamp date down to its day and drops malformed dates', async () => {
      route.query = { from: '2026-01-05T10:00:00Z', to: 'not-a-date' };
      const wrapper = await mountView();

      expect((wrapper.get('input[name="from-date"]').element as HTMLInputElement).value).toBe(
        '2026-01-05',
      );
      expect((wrapper.get('input[name="to-date"]').element as HTMLInputElement).value).toBe('');
      expect(mockGetAuditLog).toHaveBeenCalledWith({
        page: 1,
        limit: 50,
        from: new Date(2026, 0, 5, 0, 0, 0, 0).toISOString(),
      });
    });
  });

  describe('list response handling', () => {
    it('treats a response without entries or total as empty', async () => {
      mockGetAuditLog.mockResolvedValue({});
      const wrapper = await mountView();

      expect(wrapper.find('.data-table').exists()).toBe(false);
      expect(wrapper.find('.empty-state').exists()).toBe(true);
      expect(wrapper.find('[data-test="audit-retention"]').exists()).toBe(false);
    });
  });

  describe('route query changes', () => {
    it('re-reads every filter when the route query changes', async () => {
      const wrapper = await mountView();
      mockGetAuditLog.mockClear();

      route.query = {
        page: '2',
        actions: 'update-failed,rollback',
        q: 'redis',
        container: 'web',
        actor: 'alice',
        from: '2026-01-01',
        to: '2026-01-31',
      };
      await flushPromises();

      expect((wrapper.get('input[type="text"]').element as HTMLInputElement).value).toBe('redis');
      expect((wrapper.get('input[name="container-name"]').element as HTMLInputElement).value).toBe(
        'web',
      );
      expect((wrapper.get('input[name="actor"]').element as HTMLInputElement).value).toBe('alice');
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({
        page: 2,
        limit: 50,
        actions: ['update-failed', 'rollback'],
        container: 'web',
        actor: 'alice',
        from: new Date(2026, 0, 1, 0, 0, 0, 0).toISOString(),
        to: new Date(2026, 0, 31, 23, 59, 59, 999).toISOString(),
      });

      route.query = {};
      await flushPromises();

      expect((wrapper.get('input[type="text"]').element as HTMLInputElement).value).toBe('');
      expect(mockGetAuditLog).toHaveBeenLastCalledWith({ page: 1, limit: 50 });
    });
  });

  describe('guards that disabled controls normally hide', () => {
    it('ignores an export request that arrives while one is running', async () => {
      const pending = Promise.withResolvers<{ filename: string; text: string }>();
      mockExportAuditLog.mockReturnValue(pending.promise);
      const wrapper = await mountView();
      const button = wrapper.get('[data-test="audit-export-csv"]');
      await button.trigger('click');
      expect(button.attributes('disabled')).toBeDefined();

      // Strip the disabled attribute so the click reaches the handler's own re-entry guard.
      button.element.removeAttribute('disabled');
      button.element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await nextTick();

      expect(mockExportAuditLog).toHaveBeenCalledTimes(1);
      pending.resolve({ filename: 'a.csv', text: 'x' });
      await flushPromises();
    });

    it('does not page before the first or past the last page', async () => {
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 120 });
      const wrapper = await mountView();
      const buttons = wrapper.findAll('button');
      const findByIcon = (icon: string) =>
        buttons.find((button) => button.find(`.app-icon-stub[data-icon="${icon}"]`).exists());
      const prev = findByIcon('chevron-left');
      const next = findByIcon('chevron-right');
      expect(prev?.attributes('disabled')).toBeDefined();
      mockGetAuditLog.mockClear();

      // Strip the disabled attribute so the click reaches the handler's own bounds check.
      prev?.element.removeAttribute('disabled');
      prev?.element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushPromises();
      expect(mockGetAuditLog).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain('Page 1 of 3');

      for (let i = 0; i < 2; i++) {
        await next?.trigger('click');
        await flushPromises();
      }
      expect(wrapper.text()).toContain('Page 3 of 3');
      expect(next?.attributes('disabled')).toBeDefined();
      mockGetAuditLog.mockClear();

      next?.element.removeAttribute('disabled');
      next?.element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushPromises();
      expect(mockGetAuditLog).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain('Page 3 of 3');
    });
  });

  describe('timestamps and filter bar', () => {
    it('falls back to the raw timestamp when formatting throws', async () => {
      const spy = vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(() => {
        throw new RangeError('bad date');
      });
      try {
        mockGetAuditLog.mockResolvedValue({
          entries: [makeEntry({ id: 'raw', timestamp: 'raw-timestamp' })],
          total: 1,
        });
        const wrapper = await mountView();

        expect(wrapper.get('[data-row-id="raw"] .card').text()).toContain('raw-timestamp');
      } finally {
        spy.mockRestore();
      }
    });

    it('accepts the filter bar toggling its filter row', async () => {
      const wrapper = await mountView();
      const bar = wrapper.findComponent(dataViewStubs.DataFilterBar);

      bar.vm.$emit('update:showFilters', true);
      await nextTick();

      expect(bar.props('showFilters')).toBe(true);
    });
  });

  describe('detail panel', () => {
    it('keeps the selection when the panel emits open', async () => {
      mockGetAuditLog.mockResolvedValue({ entries: [makeEntry()], total: 1 });
      const wrapper = await mountView();
      await wrapper.get('.open').trigger('click');
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');

      wrapper.findComponent(dataViewStubs.DetailPanel).vm.$emit('update:open', true);
      await nextTick();

      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');
      expect(wrapper.get('.detail-content').text()).toContain('nginx');
    });
  });

  describe('row rendering', () => {
    it('picks the status icon for success, error and other statuses', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'ok', status: 'success' }),
          makeEntry({ id: 'bad', status: 'error' }),
          makeEntry({ id: 'meh', status: 'info' }),
        ],
        total: 3,
      });
      const wrapper = await mountView();

      const iconOf = (id: string) =>
        wrapper.get(`[data-row-id="${id}"] .cell-status .app-icon-stub`).attributes('data-icon');
      expect(iconOf('ok')).toBe('check');
      expect(iconOf('bad')).toBe('xmark');
      expect(iconOf('meh')).toBe('info');
    });

    it('renders version ranges, partial ranges, plain details and the empty placeholder', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'both', fromVersion: '1.0', toVersion: '2.0' }),
          makeEntry({ id: 'from', fromVersion: '1.0' }),
          makeEntry({ id: 'to', toVersion: '2.0' }),
          makeEntry({ id: 'text', details: 'just some details' }),
          makeEntry({ id: 'none' }),
        ],
        total: 5,
      });
      const wrapper = await mountView();

      const details = (id: string) => wrapper.get(`[data-row-id="${id}"] .cell-details`).text();
      expect(details('both')).toBe('1.0 → 2.0');
      expect(details('from')).toBe('1.0');
      expect(details('to')).toBe('2.0');
      expect(details('text')).toBe('just some details');
      expect(details('none')).toBe('—');
    });

    it('renders the card version line with a placeholder for a missing side', async () => {
      mockGetAuditLog.mockResolvedValue({
        entries: [
          makeEntry({ id: 'from', fromVersion: '1.0' }),
          makeEntry({ id: 'to', toVersion: '2.0' }),
        ],
        total: 2,
      });
      const wrapper = await mountView();

      expect(wrapper.get('[data-row-id="from"] .card').text()).toContain('1.0 → —');
      expect(wrapper.get('[data-row-id="to"] .card').text()).toContain('— → 2.0');
    });
  });
});
