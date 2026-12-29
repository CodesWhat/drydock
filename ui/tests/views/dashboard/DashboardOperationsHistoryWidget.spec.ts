import type { VueWrapper } from '@vue/test-utils';
import type { OperationsSummary } from '@/services/operations';
import DashboardOperationsHistoryWidget from '@/views/dashboard/components/DashboardOperationsHistoryWidget.vue';
import { mountWithPlugins } from '../../helpers/mount';

const mountedWrappers: VueWrapper[] = [];

function makeSummary(overrides: Partial<OperationsSummary> = {}): OperationsSummary {
  return {
    range: '7d',
    from: '2026-12-09T00:00:00.000Z',
    to: '2026-12-15T10:00:00.000Z',
    days: [
      { date: '2026-12-13', applied: 2, failed: 0, rolledBack: 0 },
      { date: '2026-12-14', applied: 1, failed: 1, rolledBack: 0 },
      { date: '2026-12-15', applied: 0, failed: 0, rolledBack: 3 },
    ],
    totals: { applied: 3, failed: 1, rolledBack: 3 },
    ...overrides,
  };
}

function mountWidget(
  props: Partial<InstanceType<typeof DashboardOperationsHistoryWidget>['$props']> = {},
) {
  const wrapper = mountWithPlugins(DashboardOperationsHistoryWidget, {
    props: {
      editMode: false,
      summary: makeSummary(),
      range: '7d',
      error: null,
      loading: false,
      ...props,
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('DashboardOperationsHistoryWidget', () => {
  afterEach(() => {
    mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  });

  it('renders one stacked bar per day with a segment per outcome', () => {
    const wrapper = mountWidget();

    expect(wrapper.get('[data-history-totals]').text()).toContain('7 updates');
    expect(wrapper.get('[data-history-axis]').text()).toMatch(/13.*15/);
    const days = wrapper.findAll('[data-history-day]');
    expect(days).toHaveLength(3);
    expect(
      days[1]!.findAll('[data-outcome]').map((segment) => segment.attributes('data-outcome')),
    ).toEqual(['applied', 'failed', 'rolledBack']);
    // The busiest day (3) fills the bar, a day with 2 applied fills two thirds of it.
    expect(days[2]!.get('[data-outcome="rolledBack"]').attributes('style')).toContain(
      'height: 100%',
    );
    expect(days[0]!.get('[data-outcome="applied"]').attributes('style')).toContain('height: 66.');
    expect(days[2]!.attributes('title')).toContain('2026-12-15');
  });

  it('fills the bars with the base tone colours', () => {
    const html = mountWidget().html();

    for (const tone of ['success', 'danger', 'warning']) {
      expect(html).toContain(`background-color: var(--dd-${tone});`);
      expect(html).not.toContain(`background-color: var(--dd-${tone}-text)`);
    }
  });

  it('changes Today to its UTC date when the tab stays open across midnight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T23:59:30Z'));
    try {
      const wrapper = mountWidget();
      const axis = wrapper.get('[data-history-axis]');
      expect(axis.text()).toContain('Today');

      await vi.advanceTimersByTimeAsync(29_999);
      expect(axis.text()).toContain('Today');
      await vi.advanceTimersByTimeAsync(1);

      expect(axis.text()).not.toContain('Today');
      expect(axis.text()).toContain('Dec 15');
      expect(wrapper.findAll('[data-history-day]')).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the chart usable when the reported time window is invalid', () => {
    const wrapper = mountWidget({ summary: makeSummary({ from: 'invalid' }) });
    expect(wrapper.get('[data-history-axis]').text()).not.toContain('invalid');
    expect(wrapper.findAll('[data-history-day]')).toHaveLength(3);
  });

  it('describes the chart in an aria-label with the window and totals', () => {
    const wrapper = mountWidget();

    const label = wrapper.get('[role="img"]').attributes('aria-label');
    expect(label).toContain('3 days');
    expect(label).toContain('3 applied');
    expect(label).toContain('1 failed');
    expect(label).toContain('3 rolled back');
  });

  it('exposes the numbers in a visually hidden table', () => {
    const wrapper = mountWidget();

    const table = wrapper.get('[role="table"][data-history-table]');
    expect(table.classes()).toContain('sr-only');
    expect(table.attributes('aria-label')).toContain('3 applied');
    const rows = table.findAll('[data-history-row]');
    expect(rows).toHaveLength(3);
    expect(rows[1]!.get('[role="rowheader"]').text()).toBe('2026-12-14');
    expect(rows[1]!.findAll('[role="cell"]').map((cell) => cell.text())).toEqual(['1', '1', '0']);
    expect(table.findAll('[role="columnheader"]')).toHaveLength(4);
    // The table sits beside the chart, not inside the role=img element that hides its children.
    expect(wrapper.get('[role="img"]').find('[role="table"]').exists()).toBe(false);
  });

  it('shows the totals legend', () => {
    const wrapper = mountWidget();

    expect(wrapper.text()).toContain('Applied');
    expect(wrapper.text()).toContain('Failed');
    expect(wrapper.text()).toContain('Rolled back');
  });

  it('marks the active range and emits update:range for another one', async () => {
    const wrapper = mountWidget({ range: '30d' });

    expect(wrapper.get('[data-range="30d"]').attributes('aria-pressed')).toBe('true');
    expect(wrapper.get('[data-range="7d"]').attributes('aria-pressed')).toBe('false');

    await wrapper.get('[data-range="90d"]').trigger('click');

    expect(wrapper.emitted('update:range')).toEqual([['90d']]);
  });

  it('shows the empty state when no update finished in the window', () => {
    const wrapper = mountWidget({
      summary: makeSummary({
        days: [{ date: '2026-12-15', applied: 0, failed: 0, rolledBack: 0 }],
        totals: { applied: 0, failed: 0, rolledBack: 0 },
      }),
    });

    expect(wrapper.find('[data-history-empty]').text()).toContain('No updates in this period');
    expect(wrapper.find('[data-history-chart]').exists()).toBe(false);
    expect(wrapper.find('[role="table"]').exists()).toBe(false);
    // The toggle stays so the window can be widened.
    expect(wrapper.findAll('[data-range]')).toHaveLength(3);
  });

  it('only offers a drag handle in edit mode, even before history arrives', async () => {
    const wrapper = mountWidget({ summary: undefined });
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    expect(wrapper.find('[data-history-empty]').exists()).toBe(true);

    await wrapper.setProps({ editMode: true });
    expect(wrapper.findAll('.drag-handle')).toHaveLength(1);
    await wrapper.setProps({ summary: makeSummary(), editMode: false });
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
    expect(wrapper.find('[data-history-chart]').exists()).toBe(true);
    expect(wrapper.find('[data-history-empty]').exists()).toBe(false);
  });

  it('shows loading and error states', async () => {
    const wrapper = mountWidget({ summary: undefined, loading: true });
    expect(wrapper.text()).toContain('Loading update history');

    await wrapper.setProps({ loading: false, error: 'boom' });
    await wrapper.get('[role="alert"] button').trigger('click');
    expect(wrapper.emitted('retry')).toHaveLength(1);
    expect(wrapper.text()).toContain('Failed to load update history');
    expect(wrapper.find('[data-history-chart]').exists()).toBe(false);
  });
});
