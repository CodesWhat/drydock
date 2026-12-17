import { mount } from '@vue/test-utils';
import ConfigGeneralTab from '@/components/config/ConfigGeneralTab.vue';

describe('ConfigGeneralTab coverage', () => {
  it('shows the server error banner when the server info failed to load', () => {
    const wrapper = mount(ConfigGeneralTab, {
      props: {
        loading: false,
        serverError: 'Server info unavailable',
        settingsError: '',
        serverFields: [],
        storeFields: [],
        webhookEnabled: false,
        webhookEndpoints: [],
        webhookExample: '',
        internetlessMode: false,
        updateMode: 'manual',
        updateModeLoaded: true,
        settingsLoading: false,
        cacheClearing: false,
        cacheCleared: null,
        debugDumpDownloading: false,
        debugDumpError: '',
      },
      global: {
        stubs: {
          AppIcon: { template: '<span />' },
          DataTable: { template: '<div />' },
          ToggleSwitch: { template: '<button />' },
        },
      },
    });

    expect(wrapper.text()).toContain('Server info unavailable');
  });
});
