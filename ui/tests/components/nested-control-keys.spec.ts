import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { h } from 'vue';
import ContainersGroupHeader from '@/components/containers/ContainersGroupHeader.vue';
import ContainerUpdateDialog from '@/components/containers/ContainerUpdateDialog.vue';
import DataTable from '@/components/DataTable.vue';
import { mountWithPlugins } from '../helpers/mount';

const mockUpdateContainer = vi.fn();
vi.mock('@/services/container-actions', () => ({
  updateContainer: (...args: unknown[]) => mockUpdateContainer(...args),
}));

enableAutoUnmount(afterEach);

function press(element: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  element.dispatchEvent(event);
  return event;
}

const keys = ['Enter', ' '];

describe.each(['table', 'cards'])('DataTable %s row keys', (mode) => {
  const row = { id: '1', name: 'Alpha' };
  const nested = () => [
    h('button', { class: 'act' }, 'Stop'),
    h('span', { class: 'plain' }, 'text'),
  ];

  // Card mode needs a measured width; jsdom reports none.
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1200,
    });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  });

  async function table() {
    const wrapper = mount(DataTable, {
      props: {
        columns: [{ key: 'name', label: 'Name' }],
        rows: [row],
        rowKey: 'id',
        preferCards: mode === 'cards',
        showActions: true,
      },
      slots: mode === 'cards' ? { card: nested } : { actions: nested },
    });
    await flushPromises();
    expect(wrapper.find('table').exists()).toBe(mode === 'table');
    return wrapper;
  }

  it.each(keys)('leaves "%s" on a nested button alone', async (key) => {
    const wrapper = await table();
    const event = press(wrapper.find('.act').element, key);
    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.emitted('row-click')).toBeUndefined();
  });

  it.each(keys)('opens the row on "%s" from plain content', async (key) => {
    const wrapper = await table();
    const event = press(wrapper.find('.plain').element, key);
    expect(event.defaultPrevented).toBe(true);
    expect(wrapper.emitted('row-click')).toEqual([[row]]);
  });
});

describe('DataTable header keys', () => {
  it('leaves keys on a control inside a sortable header alone', () => {
    const wrapper = mount(DataTable, {
      props: { columns: [{ key: 'name', label: 'Name' }], rows: [], rowKey: 'id' },
      slots: { 'header-name': () => h('button', { class: 'act' }, 'x') },
    });
    const event = press(wrapper.find('.act').element, 'Enter');
    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.emitted('update:sortKey')).toBeUndefined();
  });
});

describe('ContainersGroupHeader keys', () => {
  function header() {
    return mountWithPlugins(ContainersGroupHeader, {
      props: {
        group: {
          key: 'a',
          name: 'a',
          containers: [],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
        collapsed: false,
        containerActionsEnabled: true,
        containerActionsDisabledReason: '',
        inProgress: false,
        tt: (label: string) => ({ value: label, showDelay: 0 }),
      },
      global: { directives: { tooltip: {} } },
    });
  }

  it.each(keys)('leaves "%s" on Update all alone', (key) => {
    const wrapper = header();
    const event = press(wrapper.find('button').element, key);
    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.emitted('toggle')).toBeUndefined();
  });

  it.each(keys)('toggles on "%s" on the header itself', (key) => {
    const wrapper = header();
    const event = press(wrapper.element, key);
    expect(event.defaultPrevented).toBe(true);
    expect(wrapper.emitted('toggle')).toEqual([['a']]);
  });
});

describe('ContainerUpdateDialog keys', () => {
  beforeEach(() => mockUpdateContainer.mockReset());

  function dialog() {
    mount(ContainerUpdateDialog, {
      attachTo: document.body,
      props: { containerId: 'c1', containerName: 'web' },
    });
    return document.body.querySelector('[role="dialog"]') as HTMLElement;
  }

  it('names the container generically when it has neither a name nor an id', () => {
    mount(ContainerUpdateDialog, { attachTo: document.body, props: {} as { containerId: string } });
    expect(document.body.textContent).toContain('this container');
  });

  it('does not update on Enter on Cancel', async () => {
    const event = press(dialog().querySelector('button') as HTMLElement, 'Enter');
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(mockUpdateContainer).not.toHaveBeenCalled();
  });

  it('does not update on a held Enter', async () => {
    const event = press(dialog(), 'Enter', { repeat: true });
    await flushPromises();
    expect(event.defaultPrevented).toBe(true);
    expect(mockUpdateContainer).not.toHaveBeenCalled();
  });
});
