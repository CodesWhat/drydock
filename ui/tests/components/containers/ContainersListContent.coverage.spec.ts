import type { VueWrapper } from '@vue/test-utils';
import {
  computed,
  defineComponent,
  h,
  nextTick,
  provide,
  type Ref,
  ref,
  type WritableComputedRef,
} from 'vue';
import ContainerSelectionBar from '@/components/containers/ContainerSelectionBar.vue';
import ContainersListContent from '@/components/containers/ContainersListContent.vue';
import {
  type ContainersViewTableColumn,
  type ContainersViewTemplateContext,
  containersViewTemplateContextKey,
} from '@/components/containers/containersViewTemplateContext';
import DataTableColumnPicker from '@/components/DataTableColumnPicker.vue';
import { useFleetDimensions } from '@/composables/useFleetDimensions';
import type { ViewMode } from '@/preferences/schema';
import { resetPreferences } from '@/preferences/store';
import { mountWithPlugins } from '../../helpers/mount';

const { emptyKeys } = vi.hoisted(() => ({ emptyKeys: new Set<string>() }));

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>();
  return {
    ...actual,
    useI18n: (...args: Parameters<typeof actual.useI18n>) => {
      const composer = actual.useI18n(...args);
      return {
        ...composer,
        t: (key: string, ...rest: unknown[]) =>
          emptyKeys.has(key) ? '' : (composer.t as any)(key, ...rest),
      };
    },
  };
});

const DataFilterBarStub = defineComponent({
  props: ['modelValue', 'showFilters', 'filteredCount', 'totalCount', 'activeFilterCount'],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div data-test="data-filter-bar">
      <button type="button" data-test="set-view-cards" @click="$emit('update:modelValue', 'cards')">
        Cards
      </button>
      <button type="button" data-test="show-filters" @click="$emit('update:showFilters', true)">
        Filters
      </button>
      <slot name="sort" />
      <slot name="extra-buttons" />
      <slot name="left" />
      <slot name="center" />
      <slot name="filters" />
    </div>
  `,
});

function writableRef<T>(initial: T): WritableComputedRef<T> {
  const inner = ref(initial) as Ref<T>;
  return computed({
    get: () => inner.value,
    set: (value: T) => {
      inner.value = value;
    },
  });
}

function makeContext(
  overrides: Partial<ContainersViewTemplateContext> = {},
): ContainersViewTemplateContext {
  return {
    error: ref(null),
    loading: ref(false),
    containerViewMode: writableRef<ViewMode>('table'),
    containerCardReflowForced: ref(false),
    containerSortKey: writableRef('name'),
    containerSortAsc: writableRef(true),
    tableColumns: computed<ContainersViewTableColumn[]>(() => [
      { key: 'name', label: 'Container', sortable: true, icon: false },
    ]),
    showFilters: ref(false),
    filteredContainers: ref([]),
    containers: ref([]),
    activeFilterCount: computed(() => 0),
    filterSearch: ref(''),
    filterStatus: ref('all'),
    filterBouncer: ref('all'),
    filterRegistry: ref('all'),
    filterServer: ref('all'),
    filterStack: ref(''),
    filterNetwork: ref(''),
    setNetworkFilter: vi.fn(),
    serverNames: computed(() => ['host-a']),
    filterKinds: ref<string[]>([]),
    filterHidePinned: ref(false),
    clearFilters: vi.fn(),
    allColumns: [
      {
        key: 'name',
        label: 'Container',
        labelKey: 'containersView.columns.container',
        required: true,
      },
    ] as any,
    toggleColumn: vi.fn(),
    visibleColumns: ref(new Set(['name'])),
    hiddenColumnKeys: computed(() => []),
    autoHiddenColumns: computed(() => []),
    resetColumns: vi.fn(),
    tt: (label: string) => ({ value: label, showDelay: 0 }),
    groupByStack: ref(false) as any,
    groupByDependency: ref(false) as any,
    rechecking: ref(false),
    recheckAll: vi.fn(),
    expandAllGroups: vi.fn(),
    collapseAllGroups: vi.fn(),
    allGroupsCollapsed: computed(() => false),
    filterContainerIds: ref(new Set()),
    clearContainerIdsFilter: vi.fn(),
    ...overrides,
  } as unknown as ContainersViewTemplateContext;
}

describe('ContainersListContent coverage', () => {
  let wrapper: VueWrapper | null = null;

  beforeEach(() => {
    resetPreferences();
    emptyKeys.clear();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  function mountWithContext(context: ContainersViewTemplateContext, showTopology = ref(false)) {
    const Parent = defineComponent({
      setup() {
        provide(containersViewTemplateContextKey, context);
        return () =>
          h(
            ContainersListContent,
            null,
            showTopology.value ? { alternate: () => h('section', 'Network topology') } : {},
          );
      },
    });
    return mountWithPlugins(Parent, {
      global: {
        stubs: {
          AppIconButton: {
            props: ['icon', 'tooltip', 'disabled', 'ariaLabel', 'size'],
            emits: ['click'],
            template:
              '<button v-bind="$attrs" type="button" class="app-icon-button-stub" :disabled="disabled" :data-icon="icon" :aria-label="ariaLabel" @click="$emit(\'click\', $event)">{{ tooltip?.value ?? tooltip }}</button>',
          },
          ContainersGroupedViews: { template: '<div />' },
          FleetBulkActionsToolbar: { template: '<div data-test="fleet-bulk-stub" />' },
          FleetDimensionsControls: { template: '<div data-test="fleet-controls-stub" />' },
          DataFilterBar: DataFilterBarStub,
        },
      },
    });
  }

  it('shows the error banner and the loading line', () => {
    wrapper = mountWithContext(
      makeContext({ error: ref('boom') as any, loading: ref(true) as any }),
    );
    expect(wrapper.text()).toContain('boom');
    expect(wrapper.text()).toContain('Loading containers');
  });

  it('writes every filter control back to the context', async () => {
    const context = makeContext();
    wrapper = mountWithContext(context);

    await wrapper.get('input[type="text"]').setValue('nginx');
    const selects = wrapper.findAll('select');
    expect(selects).toHaveLength(4);
    await selects[0].setValue('running');
    await selects[1].setValue('safe');
    await selects[2].setValue('ghcr');
    await selects[3].setValue('host-a');
    // The kind filter is a checkbox popover, not a native select.
    context.filterKinds.value = ['major', 'minor'];
    await wrapper.get('input[type="checkbox"]').setValue(true);

    expect(context.filterSearch.value).toBe('nginx');
    expect(context.filterStatus.value).toBe('running');
    expect(context.filterBouncer.value).toBe('safe');
    expect(context.filterRegistry.value).toBe('ghcr');
    expect(context.filterServer.value).toBe('host-a');
    expect(context.filterKinds.value).toEqual(['major', 'minor']);
    expect(context.filterHidePinned.value).toBe(true);
  });

  it('shows the clear-all button for an active search and calls clearFilters', async () => {
    const context = makeContext({ filterSearch: ref('abc') as any });
    wrapper = mountWithContext(context);
    const clear = wrapper.findAll('button').find((b) => b.text() === 'Clear all');
    expect(clear).toBeDefined();
    await clear?.trigger('click');
    expect(context.clearFilters).toHaveBeenCalledOnce();
  });

  it('propagates show-filters updates from the filter bar', async () => {
    const context = makeContext();
    wrapper = mountWithContext(context);
    await wrapper.get('[data-test="show-filters"]').trigger('click');
    expect(context.showFilters.value).toBe(true);
  });

  describe('active filter chips', () => {
    it('renders a chip for every active filter', () => {
      wrapper = mountWithContext(
        makeContext({
          filterSearch: ref('  nginx  ') as any,
          filterStatus: ref('running') as any,
          filterBouncer: ref('safe') as any,
          filterRegistry: ref('dockerhub') as any,
          filterServer: ref('host-a') as any,
          filterKinds: ref(['major']) as any,
          filterHidePinned: ref(true) as any,
        }),
      );
      const text = wrapper.text();
      expect(wrapper.get<HTMLInputElement>('input[role="combobox"]').element.value).toBe(
        '  nginx  ',
      );
      expect(text).toContain('host-a');
      expect(text.toLowerCase()).toContain('running');
      expect(text.toLowerCase()).toContain('major');
    });

    it('maps ghcr and custom registries to their own labels', async () => {
      const filterRegistry = ref('ghcr');
      wrapper = mountWithContext(makeContext({ filterRegistry: filterRegistry as any }));
      expect(wrapper.text()).toContain('Registry');
      const ghcrText = wrapper.text();
      filterRegistry.value = 'custom';
      await nextTick();
      expect(wrapper.text()).toContain('Registry');
      expect(wrapper.text()).not.toBe(ghcrText);
    });

    it('falls back to the raw filter value when a label translation is empty', () => {
      emptyKeys.add('containerComponents.listContent.running');
      emptyKeys.add('containerComponents.listContent.safe');
      emptyKeys.add('containerComponents.listContent.dockerHub');
      emptyKeys.add('containerComponents.listContent.major');
      wrapper = mountWithContext(
        makeContext({
          filterStatus: ref('running') as any,
          filterBouncer: ref('safe') as any,
          filterRegistry: ref('dockerhub') as any,
          filterKinds: ref(['major']) as any,
        }),
      );
      const text = wrapper.text();
      expect(text).toContain('running');
      expect(text).toContain('safe');
      expect(text).toContain('dockerhub');
      expect(text).toContain('major');
    });

    it('uses an unmapped kind value as its own translation key and label', () => {
      wrapper = mountWithContext(makeContext({ filterKinds: ref(['weird-kind']) as any }));
      expect(wrapper.text()).toContain('weird-kind');
    });
  });

  it('shows the filtered-containers pill and clears it', async () => {
    const context = makeContext({ filterContainerIds: ref(new Set(['a', 'b'])) as any });
    wrapper = mountWithContext(context);
    expect(wrapper.text()).toContain('2');
    await wrapper.get('[data-icon="xmark"]').trigger('click');
    expect(context.clearContainerIdsFilter).toHaveBeenCalledOnce();
  });

  it('toggles stack grouping and highlights the active button', async () => {
    const context = makeContext();
    wrapper = mountWithContext(context);
    await wrapper.get('[data-icon="stack"]').trigger('click');
    expect(context.groupByStack.value).toBe(true);
    expect(wrapper.get('[data-icon="stack"]').classes()).toContain('dd-bg-elevated');
  });

  it('collapses then expands groups depending on the collapsed state', async () => {
    const collapsed = ref(false);
    const context = makeContext({
      groupByStack: ref(true) as any,
      allGroupsCollapsed: computed(() => collapsed.value) as any,
    });
    wrapper = mountWithContext(context);

    await wrapper.get('[data-test="collapse-all-groups"]').trigger('click');
    expect(context.collapseAllGroups).toHaveBeenCalledOnce();

    collapsed.value = true;
    await nextTick();
    await wrapper.get('[data-test="expand-all-groups"]').trigger('click');
    expect(context.expandAllGroups).toHaveBeenCalledOnce();
  });

  it('shows the group toggle for fleet label grouping but not for fleet grouping none', async () => {
    const fleet = useFleetDimensions(ref([]));
    const { groupBy } = fleet;
    groupBy.value = 'label';
    wrapper = mountWithContext(makeContext({ fleet }));
    expect(wrapper.find('[data-test="collapse-all-groups"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="fleet-controls-stub"]')).toHaveLength(2);

    groupBy.value = 'none';
    await nextTick();
    expect(wrapper.find('[data-test="collapse-all-groups"]').exists()).toBe(false);
  });

  it('renders the recheck button as busy while rechecking', () => {
    wrapper = mountWithContext(makeContext({ rechecking: ref(true) as any }));
    const btn = wrapper.get('[data-icon="restart"]');
    expect(btn.attributes('disabled')).toBeDefined();
    expect(btn.classes()).toContain('cursor-wait');
  });

  it('renders the fleet bulk toolbar when bulk actions are provided', () => {
    wrapper = mountWithContext(makeContext({ fleetBulk: {} as any }));
    expect(wrapper.find('[data-test="fleet-bulk-stub"]').exists()).toBe(true);
  });

  it('hides list actions in topology and restores them on return', async () => {
    const showTopology = ref(false);
    wrapper = mountWithContext(makeContext({ fleetBulk: {} as any }), showTopology);

    showTopology.value = true;
    await nextTick();
    expect(wrapper.text()).toContain('Network topology');
    expect(wrapper.find('[data-test="data-filter-bar"]').exists()).toBe(true);
    expect(wrapper.findComponent(DataTableColumnPicker).exists()).toBe(false);
    expect(wrapper.findComponent(ContainerSelectionBar).exists()).toBe(false);
    expect(wrapper.find('[data-test="fleet-bulk-stub"]').exists()).toBe(false);

    showTopology.value = false;
    await nextTick();
    expect(wrapper.text()).not.toContain('Network topology');
    expect(wrapper.findComponent(DataTableColumnPicker).exists()).toBe(true);
    expect(wrapper.findComponent(ContainerSelectionBar).exists()).toBe(true);
    expect(wrapper.find('[data-test="fleet-bulk-stub"]').exists()).toBe(true);
  });

  it('falls back to the plain column label when a labelKey disappears between filter and map', () => {
    let reads = 0;
    const flaky = {
      key: 'name',
      label: 'Plain label',
      required: false,
      get labelKey() {
        reads += 1;
        return reads === 1 ? 'containersView.columns.container' : undefined;
      },
    };
    wrapper = mountWithContext(makeContext({ allColumns: [flaky] as any }));
    const picker = wrapper.findComponent(DataTableColumnPicker);
    expect(picker.props('columns')).toEqual([
      { key: 'name', label: 'Plain label', required: false },
    ]);
  });
});
