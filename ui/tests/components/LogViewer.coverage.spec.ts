import { mount } from '@vue/test-utils';
import { i18n } from '@/boot/i18n';
import LogViewer from '@/components/LogViewer.vue';

function factory(props: Record<string, unknown> = {}) {
  return mount(LogViewer, {
    props: { entries: [], loading: false, ...props },
    slots: { entry: '<span class="entry-row" />' },
    global: { plugins: [i18n] },
  });
}

describe('LogViewer coverage', () => {
  it('shows the default empty message when none is provided', () => {
    const wrapper = factory();

    expect(wrapper.text()).toContain(i18n.global.t('sharedComponents.logViewer.emptyMessage'));
  });

  it('emits scroll when the log container scrolls', async () => {
    const wrapper = factory({ entries: [{ id: 1 }] });

    await wrapper.get('div.overflow-y-auto').trigger('scroll');

    expect(wrapper.emitted('scroll')).toHaveLength(1);
  });
});
