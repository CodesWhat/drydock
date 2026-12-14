import DataTableColumnPicker from '@/components/DataTableColumnPicker.vue';
import { mountWithPlugins } from '../helpers/mount';

const PANEL_SELECTOR = '[data-test="data-table-column-picker-panel"]';

describe('DataTableColumnPicker coverage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll(PANEL_SELECTOR).forEach((el) => el.remove());
  });

  it('flips the popover above the trigger when there is more room above', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: window.innerHeight - 40,
      bottom: window.innerHeight - 10,
      left: 12,
      right: 40,
      width: 28,
      height: 30,
      x: 12,
      y: window.innerHeight - 40,
      toJSON: () => ({}),
    } as DOMRect);
    const wrapper = mountWithPlugins(DataTableColumnPicker, {
      props: { columns: [{ key: 'status', label: 'Status' }], hiddenKeys: [] },
      attachTo: document.body,
    });

    await wrapper.find('button').trigger('click');

    const panel = document.body.querySelector<HTMLElement>(PANEL_SELECTOR);
    expect(panel?.style.bottom).toBe('44px');
    expect(panel?.style.top).toBe('');
    wrapper.unmount();
  });
});
