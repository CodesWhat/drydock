import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { useHeaderPopover } from '@/composables/useHeaderPopover';

describe('header popovers', () => {
  it('keeps the panel onscreen and restores focus for keyboard dismissal', async () => {
    const onClose = vi.fn();
    const wrapper = mount(
      defineComponent({
        setup: () => useHeaderPopover('.menu', 380, onClose),
        template:
          '<div><div class="menu"><button @click="toggle">Open</button><input /></div><button class="outside">Other</button></div>',
      }),
      { attachTo: document.body },
    );
    const button = wrapper.get('button');
    vi.spyOn(button.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 8, 32, 36));
    const handleEscape = () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    try {
      handleEscape();
      await button.trigger('click');
      expect(wrapper.vm.style.right).toBe(`${Math.max(8, window.innerWidth - 388)}px`);
      expect(wrapper.vm.style.top).toBe('48px');
      expect(wrapper.vm.style.maxHeight).toBe('calc(100dvh - 56px)');
      wrapper.get('input').element.focus();
      await wrapper.get('input').trigger('keydown', { key: 'Enter' });
      expect(wrapper.vm.open).toBe(true);
      handleEscape();
      expect(document.activeElement).toBe(button.element);
      expect(wrapper.vm.open).toBe(false);
      await button.trigger('click');
      await button.trigger('click');
      expect(wrapper.vm.open).toBe(false);
      await button.trigger('click');
      await wrapper.get('.outside').trigger('pointerdown');
      expect(wrapper.vm.open).toBe(false);
      await button.trigger('click');
      await wrapper.get('.outside').trigger('focusin');
      expect(wrapper.vm.open).toBe(false);
      await button.trigger('click');
      window.dispatchEvent(new Event('resize'));
      expect(wrapper.vm.open).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(5);
      await button.trigger('click');
    } finally {
      wrapper.unmount();
    }
    handleEscape();
    expect(onClose).toHaveBeenCalledTimes(5);
  });
});
