import { mount } from '@vue/test-utils';
import AppIconButton from '@/components/AppIconButton.vue';
import AppLogViewer from '@/components/AppLogViewer.vue';
import ConfigLogsTab from '@/components/config/ConfigLogsTab.vue';
import { tooltip as tooltipDirective } from '@/directives/tooltip';
import { resetPreferences } from '@/preferences/store';

const line = 'plain entry';

function factory(props: Record<string, unknown> = {}) {
  return mount(ConfigLogsTab, {
    props: {
      logLevel: 'info',
      entries: [
        {
          id: 1,
          timestamp: '2026-09-19T00:00:00Z',
          line,
          plainLine: line,
          ansiSegments: [{ text: line, color: null, bold: false, dim: false }],
          json: null,
        },
      ],
      loading: false,
      error: '',
      logLevelFilter: 'error',
      tail: 100,
      componentFilter: '',
      ...props,
    },
    global: { stubs: { AppIcon: true }, directives: { tooltip: tooltipDirective } },
  });
}

describe('ConfigLogsTab coverage', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPreferences();
  });

  it('resets every filter from the toolbar reset button', async () => {
    const wrapper = factory();

    const reset = wrapper
      .findAllComponents(AppIconButton)
      .find((button) => button.props('icon') === 'restart');
    await reset?.trigger('click');

    expect(wrapper.emitted('update:logLevelFilter')).toEqual([['all']]);
    expect(wrapper.emitted('update:tail')).toEqual([[100]]);
    expect(wrapper.emitted('update:componentFilter')).toEqual([['']]);
    wrapper.unmount();
  });

  it('toggles the auto-scroll pin when the viewer asks for it', async () => {
    const wrapper = factory();
    const viewer = wrapper.getComponent(AppLogViewer);
    expect(viewer.props('autoScrollPinned')).toBe(true);

    viewer.vm.$emit('toggle-pin');
    await wrapper.vm.$nextTick();

    expect(viewer.props('autoScrollPinned')).toBe(false);
    wrapper.unmount();
  });

  it('shows a dash for an entry with no component', () => {
    const wrapper = factory();

    expect(wrapper.getComponent(AppLogViewer).text()).toContain('-');
    expect(wrapper.getComponent(AppLogViewer).text()).toContain('info');
    wrapper.unmount();
  });
});
