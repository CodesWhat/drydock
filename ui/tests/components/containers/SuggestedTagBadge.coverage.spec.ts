import { mount } from '@vue/test-utils';
import SuggestedTagBadge from '@/components/containers/SuggestedTagBadge.vue';

describe('SuggestedTagBadge coverage', () => {
  it('treats a missing current tag as untagged and still shows the badge', () => {
    const wrapper = mount(SuggestedTagBadge, {
      props: { tag: 'v1.3.0', currentTag: undefined as unknown as string },
      global: {
        stubs: { AppIcon: { template: '<span />', props: ['name', 'size'] } },
        directives: { tooltip: () => {} },
      },
    });

    expect(wrapper.find('[data-test="suggested-tag-badge"]').exists()).toBe(true);
  });
});
