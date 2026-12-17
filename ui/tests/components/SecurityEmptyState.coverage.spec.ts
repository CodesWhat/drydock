import { mount } from '@vue/test-utils';
import SecurityEmptyState from '@/components/SecurityEmptyState.vue';

describe('SecurityEmptyState coverage', () => {
  it('shows scan progress and disables the scan button while scanning', () => {
    const wrapper = mount(SecurityEmptyState, {
      props: {
        hasVulnerabilityData: false,
        scannerSetupNeeded: false,
        scannerMessage: '',
        activeFilterCount: 0,
        scanning: true,
        runtimeLoading: false,
        scannerReady: true,
        scanDisabledReason: 'Scanning',
        scanProgress: { done: 1, total: 4 },
      },
      global: {
        stubs: {
          AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] },
          ScanProgressText: {
            template: '<span class="scan-progress-stub" />',
            props: ['progress'],
          },
        },
      },
    });

    const button = wrapper.get('[data-testid="security-empty-scan-now"]');
    expect(button.attributes('disabled')).toBeDefined();
    expect(wrapper.find('.scan-progress-stub').exists()).toBe(true);
  });
});
