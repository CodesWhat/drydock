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
import ContainerFilterSearch from '@/components/containers/ContainerFilterSearch.vue';
import ContainerSelectionBar from '@/components/containers/ContainerSelectionBar.vue';
import ContainersListContent from '@/components/containers/ContainersListContent.vue';
import {
  type ContainersViewTableColumn,
  type ContainersViewTemplateContext,
  containersViewTemplateContextKey,
} from '@/components/containers/containersViewTemplateContext';
import FleetDimensionsControls from '@/components/containers/FleetDimensionsControls.vue';
import { useContainerFilters } from '@/composables/useContainerFilters';
import type { ViewMode } from '@/preferences/schema';
import { preferences, resetPreferences } from '@/preferences/store';
import { mapApiContainer } from '@/utils/container-mapper';
import { mountWithPlugins } from '../../helpers/mount';

const DataTableColumnPickerStub = defineComponent({
  props: ['columns', 'hiddenKeys', 'autoHiddenKeys'],
  emits: ['toggle', 'reset'],
  template: `
    <div data-test="data-table-column-picker">
      <button
        v-for="column in columns"
        :key="column.key"
        type="button"
        :data-test="'column-picker-toggle-' + column.key"
        @click="$emit('toggle', column.key)">
        {{ column.label }}
      </button>
      <button type="button" data-test="data-table-column-picker-reset" @click="$emit('reset')">
        Reset
      </button>
    </div>
  `,
});

const DataFilterBarStub = defineComponent({
  props: [
    'modelValue',
    'showFilters',
    'filteredCount',
    'totalCount',
    'activeFilterCount',
    'hideViewToggle',
  ],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div data-test="data-filter-bar" :data-model-value="modelValue">
      <button type="button" data-test="set-view-table" @click="$emit('update:modelValue', 'table')">
        Table
      </button>
      <button type="button" data-test="set-view-cards" @click="$emit('update:modelValue', 'cards')">
        Cards
      </button>
      <slot name="sort" />
      <slot name="extra-buttons" />
      <slot name="left" />
      <slot name="center" />
      <slot name="filters" />
    </div>
  `,
});

// containerViewMode/containerSortKey/containerSortAsc are writable computeds on the real
// context, and a plain ref is not assignable to WritableComputedRef.
function writableRef<T>(initial: T): WritableComputedRef<T> {
  const inner = ref(initial) as Ref<T>;
  return computed({
    get: () => inner.value,
    set: (value: T) => {
      inner.value = value;
    },
  });
}

function makeTemplateContext(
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
      { key: 'icon', label: '', sortable: false, icon: true },
      { key: 'name', label: 'Container', sortable: true, icon: false },
      { key: 'status', label: 'Status', sortable: true, icon: false },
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
    serverNames: computed(() => []),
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
      {
        key: 'status',
        label: 'Status',
        labelKey: 'containersView.columns.status',
        required: false,
      },
      { key: 'icon', label: '', required: true },
    ] as any,
    toggleColumn: vi.fn(),
    visibleColumns: ref(new Set(['name', 'status', 'icon'])),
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

describe('ContainersListContent', () => {
  let wrapper: VueWrapper | null = null;
  beforeEach(resetPreferences);

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  function mountWithContext(
    context: ContainersViewTemplateContext,
    mountOptions: { attachTo?: HTMLElement } = {},
  ) {
    const Parent = defineComponent({
      setup() {
        provide(containersViewTemplateContextKey, context);
        return () => h(ContainersListContent);
      },
    });

    return mountWithPlugins(Parent, {
      ...mountOptions,
      global: {
        stubs: {
          AppIconButton: {
            props: ['icon', 'tooltip', 'disabled', 'ariaLabel', 'size'],
            emits: ['click'],
            template:
              '<button v-bind="$attrs" type="button" class="app-icon-button-stub" :disabled="disabled" :data-icon="icon" :data-size="size" :aria-label="ariaLabel" @click="$emit(\'click\', $event)">{{ tooltip?.value ?? tooltip }}</button>',
          },
          ContainersGroupedViews: {
            template: '<div data-test="grouped-views-stub" />',
          },
          DataFilterBar: DataFilterBarStub,
          DataTableColumnPicker: DataTableColumnPickerStub,
        },
      },
    });
  }

  it('renders the shared column picker in the extra-buttons slot', () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    expect(wrapper.find('[data-test="data-table-column-picker"]').exists()).toBe(true);
  });

  it('wires fleet controls to exact filters and label grouping without hiding stack controls', async () => {
    const filters = useContainerFilters(
      ref([
        mapApiContainer({
          id: 'edge',
          name: 'nginx',
          agent: 'Local',
          image: {
            name: 'nginx',
            tag: { value: 'latest' },
            registry: { name: 'quay', url: 'https://quay.io' },
          },
          labels: { expression: 'a=b' },
        }),
      ]),
    );
    const context = makeTemplateContext({ ...filters });
    wrapper = mountWithContext(context);
    expect(wrapper.find('[data-test="fleet-group-by"]').exists()).toBe(true);
    await wrapper.get('[data-test="fleet-group-by"]').setValue('label');
    expect(filters.fleet.groupBy.value).toBe('label');
    await wrapper.get('[data-test="fleet-group-label"]').setValue('team');
    expect(filters.fleet.groupLabel.value).toBe('team');
    await wrapper.get('[data-test="fleet-agent"]').setValue(JSON.stringify(['agent', 'Local']));
    expect(filters.fleet.agent.value).toBe(JSON.stringify(['agent', 'Local']));
    await wrapper
      .get('[data-test="fleet-registry"]')
      .setValue(JSON.stringify(['quay', 'https://quay.io']));
    expect(filters.fleet.registry.value).toBe(JSON.stringify(['quay', 'https://quay.io']));
    await wrapper.get('[data-test="fleet-tag-type"]').setValue('digest');
    expect(filters.fleet.tagType.value).toBe('digest');
    await wrapper.get('[data-test="fleet-label-key"]').setValue('expression');
    await wrapper.get('[data-test="fleet-label-match"]').setValue('equals');
    await wrapper.get('[data-test="fleet-label-value"]').setValue('a=b');
    expect(filters.fleet.labelValue.value).toBe('a=b');
    const controls = wrapper
      .findAllComponents(FleetDimensionsControls)
      .flatMap((group) => group.findAll('select, input'));
    expect(controls).toHaveLength(8);
    for (const control of controls) {
      expect(control.classes()).toContain('focus:ring-2');
      expect(control.classes()).toContain('focus:ring-[var(--dd-secondary)]');
    }
    expect(wrapper.find('button[data-icon="stack"]').exists()).toBe(true);
  });

  it('mounts the container selection bar alongside the grouped views', () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    expect(wrapper.findComponent(ContainerSelectionBar).exists()).toBe(true);
  });

  it('uses 44px icon-button sizes for group and recheck toolbar actions', () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    expect(wrapper.get('[data-icon="stack"]').attributes('data-size')).toBe('sm');
    expect(wrapper.get('[data-icon="restart"]').attributes('data-size')).toBe('sm');
    expect(wrapper.get('[data-icon="stack"]').classes()).toContain('shrink-0');
    expect(wrapper.get('[data-icon="restart"]').classes()).toContain('shrink-0');
  });

  it('gives group and recheck toolbar actions stable accessible names', () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    expect(wrapper.get('[data-icon="stack"]').attributes('aria-label')).toBe('Group by stack');
    expect(wrapper.get('[data-icon="restart"]').attributes('aria-label')).toBe(
      'Recheck for updates',
    );
  });

  it('hides the column picker in cards mode and shows it in table mode', async () => {
    const context = makeTemplateContext({
      containerViewMode: writableRef<ViewMode>('cards'),
    });
    wrapper = mountWithContext(context);

    expect(wrapper.find('[data-test="data-table-column-picker"]').exists()).toBe(false);

    context.containerViewMode.value = 'table';
    await nextTick();

    expect(wrapper.find('[data-test="data-table-column-picker"]').exists()).toBe(true);
  });

  it('wires containerViewMode through the DataFilterBar v-model', async () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    const bar = wrapper.findComponent(DataFilterBarStub);
    expect(bar.props('modelValue')).toBe('table');

    await wrapper.find('[data-test="set-view-cards"]').trigger('click');
    expect(context.containerViewMode.value).toBe('cards');
    await nextTick();
    expect(bar.props('modelValue')).toBe('cards');

    await wrapper.find('[data-test="set-view-table"]').trigger('click');
    expect(context.containerViewMode.value).toBe('table');
  });

  it('renders toolbar sort in card mode with sortable non-icon columns and wires sort updates', async () => {
    const context = makeTemplateContext({
      containerViewMode: writableRef<ViewMode>('cards'),
      containerSortKey: writableRef('name'),
      containerSortAsc: writableRef(false),
    });
    wrapper = mountWithContext(context);

    const options = wrapper
      .find('[data-test="dd-toolbar-sort-select"]')
      .findAll('option:not([disabled])');
    expect(options.map((option) => option.attributes('value'))).toEqual(['name', 'status']);

    await wrapper.find('[data-test="dd-toolbar-sort-select"]').setValue('status');

    expect(context.containerSortKey.value).toBe('status');
    expect(context.containerSortAsc.value).toBe(true);

    await wrapper.find('[data-test="dd-toolbar-sort-direction"]').trigger('click');

    expect(context.containerSortAsc.value).toBe(false);
  });

  it('treats forced card reflow as card mode and hides the view toggle through DataFilterBar', () => {
    const context = makeTemplateContext({
      containerViewMode: writableRef<ViewMode>('table'),
      containerCardReflowForced: ref(true),
      tableColumns: computed<ContainersViewTableColumn[]>(() => [
        { key: 'icon', label: 'Icon', sortable: true, icon: true },
        { key: 'name', label: 'Container', sortable: true, icon: false },
        { key: 'fixed', label: 'Fixed', sortable: false, icon: false },
      ]),
    });
    wrapper = mountWithContext(context);

    const bar = wrapper.findComponent(DataFilterBarStub);
    expect(bar.props('hideViewToggle')).toBe(true);
    expect(wrapper.find('[data-test="dd-toolbar-sort-select"]').exists()).toBe(true);

    const options = wrapper
      .find('[data-test="dd-toolbar-sort-select"]')
      .findAll('option:not([disabled])');
    expect(options.map((option) => option.attributes('value'))).toEqual(['name']);
  });

  it('does not render toolbar sort in table mode when reflow is not forced', () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    const bar = wrapper.findComponent(DataFilterBarStub);
    expect(bar.props('hideViewToggle')).toBe(false);
    expect(wrapper.find('[data-test="dd-toolbar-sort-select"]').exists()).toBe(false);
  });

  it('combines inline fields with free text and restores saved filters as chips', async () => {
    const rows = ref(
      [
        { id: 'match', name: 'nginx prod', status: 'running', agent: 'edge' },
        { id: 'stopped', name: 'nginx test', status: 'stopped', agent: 'edge' },
        { id: 'other-host', name: 'nginx dev', status: 'running' },
        { id: 'other-image', name: 'redis', status: 'running', agent: 'edge' },
      ].map((row) => mapApiContainer(row)),
    );
    const filters = useContainerFilters(rows);
    filters.filterSearch.value = 'nginx';
    wrapper = mountWithContext(
      makeTemplateContext({ ...filters, serverNames: computed(() => ['Local', 'edge']) }),
    );
    const search = wrapper.getComponent(ContainerFilterSearch);
    search.vm.$emit('select', 'status', 'running');
    search.vm.$emit('select', 'server', 'edge');
    await nextTick();

    expect(filters.filteredContainers.value.map((row) => row.id)).toEqual(['match']);
    expect(search.props('modelValue')).toBe('nginx');
    expect(preferences.containers.filters).toMatchObject({ status: 'running', server: 'edge' });

    wrapper.unmount();
    const restored = useContainerFilters(rows);
    restored.filterSearch.value = 'nginx';
    wrapper = mountWithContext(
      makeTemplateContext({ ...restored, serverNames: computed(() => ['Local', 'edge']) }),
    );
    const remove = wrapper.get('[aria-label="Remove filter: Status: Running"]');
    await remove.trigger('click');

    expect(restored.filteredContainers.value.map((row) => row.id)).toEqual(['match', 'stopped']);
    expect(preferences.containers.filters).toMatchObject({ status: 'all', server: 'edge' });
    expect(restored.filterSearch.value).toBe('nginx');
    expect(wrapper.text()).toContain('Host: edge');
  });

  it('sets fleet fields through the composer and removes each fleet chip independently', async () => {
    const containers = ref([
      mapApiContainer({
        id: 'edge',
        name: 'nginx',
        agent: 'edge',
        image: { name: 'nginx', registry: { name: 'quay', url: 'https://quay.io' } },
      }),
    ]);
    const filters = useContainerFilters(containers);
    const fleet = filters.fleet;
    const view = mountWithContext(makeTemplateContext(filters));
    wrapper = view;

    const search = view.getComponent(ContainerFilterSearch);
    const agent = JSON.stringify(['agent', 'edge']);
    const endpoint = JSON.stringify(['quay', 'https://quay.io']);
    search.vm.$emit('select', 'agent', agent);
    search.vm.$emit('select', 'endpoint', endpoint);
    search.vm.$emit('select', 'tag', 'digest');
    search.vm.$emit('select', 'pinned', 'hide');
    search.vm.$emit('select', 'label', 'stack');
    await nextTick();
    expect(wrapper.text()).toContain('Has label: stack');
    fleet.labelValue.value = 'test';
    fleet.labelMatch.value = 'equals';
    await nextTick();

    expect(preferences.containers.fleet).toMatchObject({
      agent,
      registry: endpoint,
      tagType: 'digest',
    });
    expect(filters.filterHidePinned.value).toBe(true);
    expect(wrapper.findAll('[data-test="active-filter-chip"]')).toHaveLength(5);

    async function removeChip(label: string) {
      await view.get(`[aria-label="Remove filter: ${label}"]`).trigger('click');
    }
    await removeChip('Agent: edge');
    expect(preferences.containers.fleet).toMatchObject({
      agent: 'all',
      registry: endpoint,
      tagType: 'digest',
      labelKey: 'stack',
    });
    await removeChip('Registry endpoint: quay · https://quay.io');
    expect(fleet.registry.value).toBe('all');
    expect(fleet.tagType.value).toBe('digest');
    await removeChip('Tag type: Digest pinned');
    expect(fleet.tagType.value).toBe('all');
    await removeChip('Equals: stack=test');
    expect(fleet.labelKey.value).toBe('');
    await removeChip('Hidden: Pinned');
    expect(filters.filterHidePinned.value).toBe(false);
    expect(wrapper.findAll('[data-test="active-filter-chip"]')).toHaveLength(0);
  });

  it('offers stack, network and label values from the containers and removes their chips', async () => {
    const containers = ref([
      mapApiContainer({
        id: 'web',
        name: 'web',
        labels: { 'com.docker.compose.project': 'shop', tier: 'front' },
        details: { networks: ['proxy', 'shop_default'] },
        image: { name: 'web', registry: { name: 'hub', url: '' } },
      }),
    ]);
    const filters = useContainerFilters(containers);
    const view = mountWithContext(makeTemplateContext({ ...filters, containers }));
    wrapper = view;
    const search = view.getComponent(ContainerFilterSearch);
    const values = (key: string) =>
      search
        .props('fields')
        .find((field) => field.key === key)
        ?.options.map((option) => option.value);

    expect(values('stack')).toEqual(['shop']);
    expect(values('network')).toEqual(['proxy', 'shop_default']);
    expect(values('label')).toEqual([
      'com.docker.compose.project',
      'com.docker.compose.project=shop',
      'tier',
      'tier=front',
    ]);

    search.vm.$emit('select', 'stack', 'shop');
    filters.setNetworkFilter('proxy', 'remote-scope');
    search.vm.$emit('select', 'network', 'proxy');
    search.vm.$emit('select', 'label', 'tier=front');
    await nextTick();
    expect(filters.filterStack.value).toBe('shop');
    expect(filters.filterNetwork.value).toBe('proxy');
    expect(filters.filterNetworkScope.value).toBe('');
    expect(filters.fleet.labelKey.value).toBe('tier');
    expect(filters.fleet.labelMatch.value).toBe('equals');
    expect(filters.fleet.labelValue.value).toBe('front');
    expect(view.findAll('[data-test="active-filter-chip"]').map((chip) => chip.text())).toEqual([
      'Stack: shop',
      'Network: proxy',
      'Equals: tier=front',
    ]);

    filters.setNetworkFilter('proxy', 'remote-scope');
    await view.get('[aria-label="Remove filter: Stack: shop"]').trigger('click');
    await view.get('[aria-label="Remove filter: Network: proxy"]').trigger('click');
    expect(filters.filterStack.value).toBe('');
    expect(filters.filterNetwork.value).toBe('');
    expect(filters.filterNetworkScope.value).toBe('');

    search.vm.$emit('select', 'label', 'tier');
    await nextTick();
    expect(filters.fleet.labelMatch.value).toBe('exists');
    expect(filters.fleet.labelValue.value).toBe('');
  });

  it('selects the literal label key and value from an equality suggestion', async () => {
    const containers = ref([
      mapApiContainer({
        id: 'web',
        name: 'web',
        labels: { a: 'b=c', 'a=b': 'c' },
        image: { name: 'web', registry: { name: 'hub', url: '' } },
      }),
    ]);
    const filters = useContainerFilters(containers);
    wrapper = mountWithContext(makeTemplateContext({ ...filters, containers }));
    const input = wrapper.getComponent(ContainerFilterSearch).get('input');
    await input.setValue('label:"a=b"=c');
    await input.trigger('keydown', { key: 'Enter' });
    expect(filters.fleet.labelMatch.value).toBe('equals');
    expect(filters.fleet.labelKey.value).toBe('a=b');
    expect(filters.fleet.labelValue.value).toBe('c');
  });

  it('keeps only the view switch of the view controls while another view is shown', () => {
    const Parent = defineComponent({
      setup() {
        provide(
          containersViewTemplateContextKey,
          makeTemplateContext({ containerCardReflowForced: ref(true) }),
        );
        return () =>
          h(ContainersListContent, null, {
            alternate: () => h('div', { 'data-test': 'alternate' }),
            'view-switch': () => h('div', { 'data-test': 'switch' }),
          });
      },
    });
    const view = mountWithPlugins(Parent, {
      global: {
        stubs: {
          DataFilterBar: DataFilterBarStub,
          DataTableColumnPicker: DataTableColumnPickerStub,
          ContainersGroupedViews: { template: '<div data-test="grouped-views-stub" />' },
          ContainerSelectionBar: true,
          FleetBulkActionsToolbar: true,
          AppIconButton: {
            props: ['icon'],
            template: '<button type="button" :data-icon="icon" />',
          },
        },
      },
    });
    wrapper = view;

    expect(view.find('[data-test="alternate"]').exists()).toBe(true);
    expect(view.find('[data-test="switch"]').exists()).toBe(true);
    expect(view.find('[data-test="grouped-views-stub"]').exists()).toBe(false);
    expect(view.getComponent(DataFilterBarStub).props('hideViewToggle')).toBe(true);
    expect(view.find('[data-test="data-table-column-picker"]').exists()).toBe(false);
    expect(view.find('[data-icon="stack"]').exists()).toBe(false);
    expect(view.find('[data-test="group-by-dependency"]').exists()).toBe(false);
    expect(view.find('[data-icon="restart"]').exists()).toBe(true);
  });

  it('clears a partial field and returns focus to the empty search', async () => {
    const filters = useContainerFilters(ref([]));
    filters.filterStatus.value = 'running';
    wrapper = mountWithContext(makeTemplateContext(filters), { attachTo: document.body });
    const input = wrapper.get<HTMLInputElement>('input[role="combobox"]');
    input.element.focus();
    await input.setValue('status:st');
    const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear all')!;
    clear.element.focus();
    await nextTick();
    await clear.trigger('click');
    expect(document.activeElement).toBe(input.element);
    expect(input.element.value).toBe('');
    expect(input.attributes('aria-expanded')).toBe('false');
    expect(filters.filterSearch.value).toBe('');
    expect(filters.filterStatus.value).toBe('all');
  });

  it('keeps an offline server removable when it drops out of the suggestions', async () => {
    const context = makeTemplateContext();
    context.filterServer.value = 'offline';
    wrapper = mountWithContext(context);
    const search = wrapper.getComponent(ContainerFilterSearch);
    expect(search.props('fields').some((field) => field.key === 'server')).toBe(false);
    search.vm.$emit('select', 'server', 'online');
    await nextTick();
    await wrapper.get('[aria-label="Remove filter: Host: offline"]').trigger('click');
    expect(context.filterServer.value).toBe('all');
  });

  it('adds each selected update kind once and removes just that kind', async () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);
    const search = wrapper.getComponent(ContainerFilterSearch);
    search.vm.$emit('select', 'kind', 'major');
    search.vm.$emit('select', 'kind', 'minor');
    search.vm.$emit('select', 'kind', 'major');
    await nextTick();

    expect(context.filterKinds.value).toEqual(['major', 'minor']);
    await wrapper.get('[aria-label="Remove filter: Kind: Major"]').trigger('click');
    expect(context.filterKinds.value).toEqual(['minor']);
    expect(wrapper.text()).toContain('Kind: Minor');
  });

  it('renders the version update kind option with its translated label', async () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context, { attachTo: document.body });

    await wrapper.get('[data-test="container-kind-filter-button"]').trigger('click');

    expect(
      document.body.querySelector('[data-test="container-kind-filter-option-version"]')
        ?.textContent,
    ).toContain('Version Update');
  });

  it('shows the translated version update active-filter chip', () => {
    const context = makeTemplateContext({
      filterKinds: ref(['version']),
      activeFilterCount: computed(() => 1),
    });
    wrapper = mountWithContext(context);

    expect(wrapper.text()).toContain('Kind: Version Update');
  });

  it('selects two kinds from the picker and renders one removable chip per kind', async () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context, { attachTo: document.body });

    await wrapper.get('[data-test="container-kind-filter-button"]').trigger('click');
    const panel = document.body.querySelector('[data-test="container-kind-filter-panel"]');
    panel?.querySelector<HTMLElement>('[data-test="container-kind-filter-option-patch"]')?.click();
    await nextTick();
    panel?.querySelector<HTMLElement>('[data-test="container-kind-filter-option-minor"]')?.click();
    await nextTick();

    expect(context.filterKinds.value).toEqual(['patch', 'minor']);
    expect(wrapper.get('[data-test="container-kind-filter-button"]').text()).toBe('Minor, Patch');
    expect(wrapper.findAll('[data-test="active-filter-chip"]').map((chip) => chip.text())).toEqual([
      'Kind: Patch',
      'Kind: Minor',
    ]);
  });

  it('removes a single kind when its chip is dismissed', async () => {
    const context = makeTemplateContext({
      filterKinds: ref(['patch', 'minor']),
      activeFilterCount: computed(() => 1),
    });
    wrapper = mountWithContext(context);

    const removeButtons = wrapper.findAll('[data-test="active-filter-chip-remove"]');
    expect(removeButtons).toHaveLength(2);
    await removeButtons[0].trigger('click');

    expect(context.filterKinds.value).toEqual(['minor']);
    expect(wrapper.findAll('[data-test="active-filter-chip"]').map((chip) => chip.text())).toEqual([
      'Kind: Minor',
    ]);
  });

  it('clears the whole kind selection from the picker "all" row', async () => {
    const context = makeTemplateContext({ filterKinds: ref(['patch', 'minor']) });
    wrapper = mountWithContext(context, { attachTo: document.body });

    await wrapper.get('[data-test="container-kind-filter-button"]').trigger('click');
    (document.body.querySelector('[data-test="container-kind-filter-all"]') as HTMLElement).click();
    await nextTick();

    expect(context.filterKinds.value).toEqual([]);
  });

  it('passes only labelled catalog columns (translated) to the picker', () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    // icon has no labelKey, so it is excluded from the picker's toggleable columns.
    expect(wrapper.find('[data-test="column-picker-toggle-icon"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="column-picker-toggle-name"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="column-picker-toggle-status"]').exists()).toBe(true);
  });

  it('passes the picker-hidden set only — a column hidden by preference is reflected as hidden', () => {
    const context = makeTemplateContext({
      visibleColumns: ref(new Set(['name', 'icon'])),
    });
    wrapper = mountWithContext(context);

    const picker = wrapper.findComponent(DataTableColumnPickerStub);
    expect(picker.props('hiddenKeys')).toEqual(['status']);
  });

  it('threads only picker-eligible auto-hidden columns to the picker (#display-honesty)', () => {
    const context = makeTemplateContext({
      // "icon" has no labelKey (not picker-eligible) — it should be dropped even though
      // it's in the auto-hidden set; "status" is picker-eligible and should survive.
      autoHiddenColumns: computed(() => [
        { key: 'status', label: 'Status', px: 'px-3', required: false },
        { key: 'icon', label: '', px: 'px-0', required: true },
      ]),
    });
    wrapper = mountWithContext(context);

    const picker = wrapper.findComponent(DataTableColumnPickerStub);
    expect(picker.props('autoHiddenKeys')).toEqual(['status']);
  });

  it('passes an empty auto-hidden set to the picker when nothing is auto-hidden', () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    const picker = wrapper.findComponent(DataTableColumnPickerStub);
    expect(picker.props('autoHiddenKeys')).toEqual([]);
  });

  it('emits toggleColumn via the picker toggle event', async () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    await wrapper.find('[data-test="column-picker-toggle-status"]').trigger('click');

    expect(context.toggleColumn).toHaveBeenCalledWith('status');
  });

  it('calls resetColumns via the picker reset event', async () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);

    await wrapper.find('[data-test="data-table-column-picker-reset"]').trigger('click');

    expect(context.resetColumns).toHaveBeenCalledOnce();
  });

  it('toggles dependency grouping from its own toolbar button', async () => {
    const context = makeTemplateContext();
    wrapper = mountWithContext(context);
    const button = wrapper.get('[data-test="group-by-dependency"]');

    expect(button.attributes('aria-label')).toBe('Group by dependency');
    expect(button.classes()).not.toContain('dd-bg-elevated');

    await button.trigger('click');

    expect(context.groupByDependency.value).toBe(true);
    expect(wrapper.get('[data-test="group-by-dependency"]').classes()).toContain('dd-bg-elevated');
  });

  it('offers expand and collapse all in dependency grouping too', () => {
    const context = makeTemplateContext();
    context.groupByDependency.value = true;
    wrapper = mountWithContext(context);

    expect(wrapper.find('[data-test="collapse-all-groups"]').exists()).toBe(true);
  });
});
