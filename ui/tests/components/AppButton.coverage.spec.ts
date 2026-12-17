import { mount } from '@vue/test-utils';
import AppButton from '@/components/AppButton.vue';

describe('AppButton coverage', () => {
  it('treats an aria-label attribute as the explicit label prop', () => {
    const wrapper = mount(AppButton, {
      attrs: { 'aria-label': 'From attr' },
      slots: { default: 'Go' },
    });

    expect(wrapper.get('button').attributes('aria-label')).toBe('From attr');
  });
});
