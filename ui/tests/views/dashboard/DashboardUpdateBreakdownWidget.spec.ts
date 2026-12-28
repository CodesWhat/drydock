import DashboardUpdateBreakdownWidget from '@/views/dashboard/components/DashboardUpdateBreakdownWidget.vue';
import type { UpdateBreakdownBucket } from '@/views/dashboard/dashboardTypes';
import { mountWithPlugins } from '../../helpers/mount';

function bucket(
  kind: UpdateBreakdownBucket['kind'],
  label: string,
  count = 0,
): UpdateBreakdownBucket {
  return {
    kind,
    label,
    color: 'var(--dd-primary)',
    colorMuted: 'var(--dd-primary-muted)',
    icon: 'hashtag',
    count,
  };
}

describe('DashboardUpdateBreakdownWidget', () => {
  it('explains the image update bucket and leaves the version buckets bare', () => {
    const wrapper = mountWithPlugins(DashboardUpdateBreakdownWidget, {
      props: {
        editMode: false,
        totalUpdates: 1,
        updateBreakdownBuckets: [bucket('major', 'Major', 1), bucket('digest', 'Image Update')],
      },
    });
    const cells = wrapper.findAll('[data-test="breakdown-row"]');
    expect(cells).toHaveLength(2);
    expect(cells[0].attributes('title')).toBeUndefined();
    expect(cells[1].attributes('title')).toBe('Same tag, new image digest');
    wrapper.unmount();
  });

  it('shows the count and the names of matching containers', () => {
    const wrapper = mountWithPlugins(DashboardUpdateBreakdownWidget, {
      props: {
        editMode: false,
        totalUpdates: 2,
        updateBreakdownBuckets: [{ ...bucket('patch', 'Patch', 2), names: ['nginx', 'redis'] }],
      },
    });
    const row = wrapper.get('[data-test="breakdown-row"]');
    expect(row.text()).toContain('2');
    expect(row.get('[data-test="breakdown-names"]').text()).toBe('nginx, redis');
  });

  it('keeps navigation and rearrangement available in the empty state', async () => {
    const wrapper = mountWithPlugins(DashboardUpdateBreakdownWidget, {
      props: { editMode: true, totalUpdates: 0, updateBreakdownBuckets: [] },
    });
    expect(wrapper.text()).toContain('No updates to categorize');
    expect(wrapper.get('[data-test="widget-header"]').find('.drag-handle').exists()).toBe(true);
    await wrapper.get('[data-test="widget-view-all"]').trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(1);
  });
});
