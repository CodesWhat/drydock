import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import ContainerKindFilter from '@/components/containers/ContainerKindFilter.vue';
import { mountWithPlugins } from '../../helpers/mount';

const OPTIONS = [
  { value: 'major', label: 'Major' },
  { value: 'minor', label: 'Minor' },
  { value: 'patch', label: 'Patch' },
];

describe('ContainerKindFilter', () => {
  let wrapper: VueWrapper | null = null;

  function mountFilter(modelValue: string[]) {
    wrapper = mountWithPlugins(ContainerKindFilter, {
      attachTo: document.body,
      props: { modelValue, options: OPTIONS, allLabel: 'All Containers' },
      global: {
        stubs: {
          AppButton: {
            emits: ['click'],
            template:
              '<button v-bind="$attrs" type="button" @click="$emit(\'click\')"><slot /></button>',
          },
        },
      },
    });
    return wrapper;
  }

  function panel(): Element | null {
    return document.body.querySelector('[data-test="container-kind-filter-panel"]');
  }

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('shows the all label when nothing is selected', () => {
    mountFilter([]);
    expect(wrapper?.get('[data-test="container-kind-filter-button"]').text()).toBe(
      'All Containers',
    );
  });

  it('lists selected labels in option order and falls back to the raw value for unknown kinds', () => {
    mountFilter(['patch', 'major']);
    expect(wrapper?.get('[data-test="container-kind-filter-button"]').text()).toBe('Major, Patch');
    wrapper?.unmount();
    mountFilter(['mystery']);
    expect(wrapper?.get('[data-test="container-kind-filter-button"]').text()).toBe('mystery');
  });

  it('adds a kind, removes a kind, and clears the selection', async () => {
    mountFilter(['minor']);
    await wrapper?.get('[data-test="container-kind-filter-button"]').trigger('click');

    panel()
      ?.querySelector<HTMLElement>('[data-test="container-kind-filter-option-patch"]')
      ?.click();
    panel()
      ?.querySelector<HTMLElement>('[data-test="container-kind-filter-option-minor"]')
      ?.click();
    panel()?.querySelector<HTMLElement>('[data-test="container-kind-filter-all"]')?.click();

    expect(wrapper?.emitted('update:modelValue')).toEqual([[['minor', 'patch']], [[]], [[]]]);
  });

  it('toggles open and closed from the button, Escape and an outside click', async () => {
    mountFilter([]);
    const button = wrapper?.get('[data-test="container-kind-filter-button"]');

    await button?.trigger('click');
    expect(panel()).not.toBeNull();
    await button?.trigger('click');
    expect(panel()).toBeNull();

    await button?.trigger('click');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await nextTick();
    expect(panel()).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(panel()).toBeNull();

    await button?.trigger('click');
    document.body.click();
    await nextTick();
    expect(panel()).toBeNull();

    // Escape while closed is a no-op.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(panel()).toBeNull();
  });

  it('opens upward when there is more room above the button than below', async () => {
    mountFilter([]);
    const button = wrapper?.get('[data-test="container-kind-filter-button"]');
    const element = button?.element as HTMLElement;
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
      top: window.innerHeight - 20,
      bottom: window.innerHeight - 4,
      left: 10,
    } as DOMRect);

    await button?.trigger('click');

    const style = (panel() as HTMLElement).style;
    expect(style.bottom).not.toBe('');
    expect(style.top).toBe('');
  });

  it('opens downward when there is room below the button', async () => {
    mountFilter([]);
    const button = wrapper?.get('[data-test="container-kind-filter-button"]');
    vi.spyOn(button?.element as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      top: 10,
      bottom: 30,
      left: 10,
    } as DOMRect);

    await button?.trigger('click');

    const style = (panel() as HTMLElement).style;
    expect(style.top).not.toBe('');
    expect(style.bottom).toBe('');
  });
});
