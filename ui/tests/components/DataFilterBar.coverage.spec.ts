import { mount } from '@vue/test-utils';
import DataFilterBar from '@/components/DataFilterBar.vue';

function factory(props: Record<string, unknown> = {}, slots: Record<string, string> = {}) {
  return mount(DataFilterBar, {
    props: { filteredCount: 1, totalCount: 2, showFilters: false, ...props },
    slots,
    global: {
      stubs: {
        AppIcon: { template: '<span />' },
        AppIconButton: {
          props: ['icon', 'ariaLabel'],
          template: '<button class="icon-btn" :aria-label="ariaLabel"><slot /></button>',
        },
      },
      directives: { tooltip: {} },
    },
  });
}

describe('DataFilterBar coverage', () => {
  it('capitalizes the id when a view mode has no translation', () => {
    const wrapper = factory({
      modelValue: 'kanban',
      viewModes: [{ id: 'kanban', icon: 'grid' }],
    });

    const labels = wrapper.findAll('button.icon-btn').map((b) => b.attributes('aria-label'));
    expect(labels.some((label) => label?.includes('Kanban'))).toBe(true);
  });

  it('stops click propagation from the filter panel', async () => {
    const outer = vi.fn();
    const wrapper = factory(
      { showFilters: true },
      { filters: '<span data-test="filter-content">filters</span>' },
    );
    wrapper.element.addEventListener('click', outer);
    document.body.appendChild(wrapper.element);

    await wrapper.get('[data-test="filter-content"]').trigger('click');

    expect(outer).not.toHaveBeenCalled();
    wrapper.element.remove();
  });
});
