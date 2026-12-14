import { mount } from '@vue/test-utils';
import AppIconButton from '@/components/AppIconButton.vue';

vi.mock('@/composables/useIcons', () => ({
  useIcons: () => ({ icon: (name: string) => `resolved:${name}`, iconScale: { value: 1 } }),
}));

describe('AppIconButton coverage', () => {
  it('renders the spinner icon inside a link when loading', () => {
    const wrapper = mount(AppIconButton, {
      props: { icon: 'edit', href: '/somewhere', loading: true },
      global: { directives: { tooltip: () => {} } },
    });

    const link = wrapper.get('a');
    expect(link.attributes('href')).toBe('/somewhere');
    expect(link.find('.dd-spin').exists()).toBe(true);
  });
});
