import DashboardSecurityOverviewWidget from '@/views/dashboard/components/DashboardSecurityOverviewWidget.vue';
import { mountWithPlugins } from '../../helpers/mount';

function mountWidget(overrides: Record<string, unknown> = {}) {
  return mountWithPlugins(DashboardSecurityOverviewWidget, {
    props: {
      editMode: false,
      securityCleanCount: 4,
      securityIssueCount: 2,
      securityNotScannedCount: 3,
      securitySeverityTotals: { critical: 1, high: 1, medium: 0, low: 0 },
      securityTotalCount: 9,
      showSecuritySeverityBreakdown: true,
      vulnerabilities: [
        { id: 'CVE-1', image: 'nginx:1', package: 'openssl', severity: 'CRITICAL' as const },
        { id: 'CVE-2', image: 'redis:7', package: 'zlib', severity: 'HIGH' as const },
      ],
      ...overrides,
    },
  });
}

describe('DashboardSecurityOverviewWidget coverage', () => {
  it('shows image counts, severity counts and issue details', async () => {
    const wrapper = mountWidget({ editMode: true });
    expect(wrapper.get('[data-test="security-headline"]').text()).toMatch(
      /2 of 9.*4 Clean.*3 Not Scanned/i,
    );
    expect(wrapper.findAll('[data-test="severity-row"]').map((row) => row.text())).toEqual([
      'Critical1',
      'High1',
      'Medium0',
      'Low0',
    ]);
    expect(wrapper.findAll('[data-test="vulnerability-row"]')).toHaveLength(2);
    expect(wrapper.get('[data-test="widget-header"]').find('.drag-handle').exists()).toBe(true);
    await wrapper.get('[data-test="widget-view-all"]').trigger('click');
    expect(wrapper.emitted('viewAll')).toHaveLength(1);
  });

  it('uses an explicit empty state and honors the severity breakdown setting', () => {
    const wrapper = mountWidget({
      securityTotalCount: 0,
      showSecuritySeverityBreakdown: false,
      vulnerabilities: [],
    });
    expect(wrapper.get('[data-test="security-empty"]').text()).toContain('No images');
    expect(wrapper.find('[data-test="security-severity-breakdown"]').exists()).toBe(false);
    expect(wrapper.find('.drag-handle').exists()).toBe(false);
  });
});
