import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import NotificationBell from '@/components/NotificationBell.vue';
import { tooltip as tooltipDirective } from '@/directives/tooltip';

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@/services/audit', () => ({
  getAuditLog: vi.fn().mockResolvedValue({ entries: [] }),
}));

describe('NotificationBell coverage', () => {
  it('ignores a pointerdown outside the wrapper while the panel is already closed', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(NotificationBell, {
      global: {
        plugins: [pinia],
        stubs: { AppIcon: { template: '<span />', props: ['name', 'size'] } },
        directives: { tooltip: tooltipDirective },
      },
    });
    await flushPromises();

    const outside = document.createElement('div');
    document.body.appendChild(outside);
    outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await flushPromises();

    expect(wrapper.find('[data-test="notification-dropdown"]').exists()).toBe(false);
    outside.remove();
    wrapper.unmount();
  });
});
