import { mount } from '@vue/test-utils';
import BaseImageUpdateBadge from '@/components/containers/BaseImageUpdateBadge.vue';

describe('BaseImageUpdateBadge', () => {
  const globalConfig = {
    directives: {
      tooltip: {
        mounted(el: HTMLElement, binding: { value: string }) {
          el.dataset.tooltip = binding.value;
        },
      },
    },
  };

  it('renders the icon-only variant by default with the rebuild message as label and tooltip', () => {
    const wrapper = mount(BaseImageUpdateBadge, { global: globalConfig });
    const badge = wrapper.get('[data-test="base-image-update-badge"]');
    expect(badge.attributes('aria-label')).toBe('Base image update, rebuild needed');
    expect(badge.attributes('data-tooltip')).toContain('rebuild the image to apply it');
    expect(badge.text()).toBe('');
  });

  it('renders the label text in the inline variant', () => {
    const wrapper = mount(BaseImageUpdateBadge, {
      props: { variant: 'inline' },
      global: globalConfig,
    });
    const badge = wrapper.get('[data-test="base-image-update-badge"]');
    expect(badge.text()).toBe('Base image update, rebuild needed');
    expect(badge.attributes('data-tooltip')).toContain('locally built image');
  });
});
