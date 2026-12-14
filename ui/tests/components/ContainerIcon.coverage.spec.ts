import { mount } from '@vue/test-utils';
import ContainerIcon from '@/components/ContainerIcon.vue';

describe('ContainerIcon coverage', () => {
  it('falls back to the default icon when the icon is only whitespace', () => {
    const wrapper = mount(ContainerIcon, {
      props: { icon: '   ' },
      global: {
        stubs: { AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] } },
      },
    });

    expect(wrapper.find('img').attributes('src')).toBeUndefined();
    expect(wrapper.find('img').classes()).not.toContain('dark:invert');
  });
});
