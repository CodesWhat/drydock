import { mount } from '@vue/test-utils';
import AnnouncementBanner from '@/components/AnnouncementBanner.vue';

describe('AnnouncementBanner coverage', () => {
  it('renders the action button without a test id when no prefix is given', () => {
    const wrapper = mount(AnnouncementBanner, {
      props: { title: 'Notice', actionLabel: 'Retry' },
      global: { stubs: { AppIcon: { template: '<span />', props: ['name', 'size'] } } },
    });

    const button = wrapper.get('button');
    expect(button.text()).toContain('Retry');
    expect(button.attributes('data-testid')).toBeUndefined();
  });
});
