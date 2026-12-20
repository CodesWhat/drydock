describe('useColumnVisibility mutants', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  async function load() {
    const mod = await import('@/composables/useColumnVisibility');
    return mod.useColumnVisibility();
  }

  it('ships the column catalog with its labels, i18n keys, alignment and padding', async () => {
    const { allColumns } = await load();

    expect(
      allColumns.map(({ key, label, labelKey, headerTooltipKey, align, px, required, icon }) => ({
        key,
        label,
        labelKey,
        headerTooltipKey,
        align,
        px,
        required,
        icon,
      })),
    ).toEqual([
      {
        key: 'icon',
        label: '',
        labelKey: undefined,
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-0',
        required: true,
        icon: true,
      },
      {
        key: 'name',
        label: 'Container',
        labelKey: 'containersView.columns.container',
        headerTooltipKey: undefined,
        align: 'text-start',
        px: 'px-5',
        required: true,
        icon: undefined,
      },
      {
        key: 'version',
        label: 'Tag',
        labelKey: 'containersView.columns.tag',
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-5',
        required: false,
        icon: undefined,
      },
      {
        key: 'softwareVersion',
        label: 'Software Version',
        labelKey: 'containersView.columns.version',
        headerTooltipKey: 'containersView.columns.versionTooltip',
        align: undefined,
        px: 'px-5',
        required: false,
        icon: undefined,
      },
      {
        key: 'kind',
        label: 'Update',
        labelKey: 'containersView.columns.update',
        headerTooltipKey: 'containersView.columns.updateTooltip',
        align: undefined,
        px: 'px-3',
        required: false,
        icon: undefined,
      },
      {
        key: 'status',
        label: 'Status',
        labelKey: 'containersView.columns.status',
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-3',
        required: false,
        icon: undefined,
      },
      {
        key: 'server',
        label: 'Host',
        labelKey: 'containersView.columns.host',
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-3',
        required: false,
        icon: undefined,
      },
      {
        key: 'registry',
        label: 'Registry',
        labelKey: 'containersView.columns.registry',
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-3',
        required: false,
        icon: undefined,
      },
      {
        key: 'links',
        label: 'Resources',
        labelKey: 'containersView.columns.resources',
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-1',
        required: false,
        icon: undefined,
      },
      {
        key: 'uptime',
        label: 'Uptime',
        labelKey: 'containersView.columns.uptime',
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-3',
        required: false,
        icon: undefined,
      },
      {
        key: 'ports',
        label: 'Ports',
        labelKey: 'containersView.columns.ports',
        headerTooltipKey: undefined,
        align: undefined,
        px: 'px-3',
        required: false,
        icon: undefined,
      },
    ]);
  });
});
