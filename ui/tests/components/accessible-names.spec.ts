import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mount } from '@vue/test-utils';
import ContainerIcon from '@/components/ContainerIcon.vue';
import ConfigGeneralTab from '@/components/config/ConfigGeneralTab.vue';
import StatusDot from '@/components/StatusDot.vue';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('accessible names', () => {
  it('marks the container logo as decorative, since the name sits beside it', () => {
    const wrapper = mount(ContainerIcon, {
      props: { icon: 'sh-nginx' },
      global: { stubs: { AppIcon: true } },
    });
    expect(wrapper.get('img').attributes('alt')).toBe('');
  });

  it('exposes a labelled status dot as an image so the label is read', () => {
    const wrapper = mount(StatusDot, { attrs: { 'aria-label': 'Connected' } });
    expect(wrapper.attributes('role')).toBe('img');
  });

  it('names the internetless mode switch and lets the webhook example be scrolled by keyboard', () => {
    const wrapper = mount(ConfigGeneralTab, {
      props: {
        loading: false,
        serverError: '',
        settingsError: '',
        serverFields: [],
        storeFields: [],
        webhookEnabled: true,
        webhookEndpoints: [],
        webhookExample: 'curl -X POST http://localhost:3000/api/webhook/watch',
        internetlessMode: false,
        updateMode: 'manual',
        updateModeLoaded: true,
        settingsLoading: false,
        cacheClearing: false,
        cacheCleared: null,
        debugDumpDownloading: false,
        debugDumpError: '',
      },
      global: { stubs: { AppIcon: true, DataTable: true } },
    });
    expect(wrapper.get('[data-test="internetless-mode-toggle"]').attributes('aria-label')).toBe(
      'Internetless mode',
    );
    expect(wrapper.get('pre').attributes('tabindex')).toBe('0');
  });

  it('underlines the GPU container links that sit inside running text', () => {
    const links = read('src/views/dashboard/components/DashboardGpuWidget.vue').match(
      /<RouterLink [^>]*>/g,
    );
    expect(links?.length).toBeGreaterThan(0);
    for (const link of links ?? []) {
      expect(link).toMatch(/class="[^"]*(?<![-:])\bunderline\b/);
    }
  });
});
