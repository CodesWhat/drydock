import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import AppBadge from '@/components/AppBadge.vue';
import AppStatusIndicator from '@/components/AppStatusIndicator.vue';
import { resetPreferences } from '@/preferences/store';
import { useEventStreamStore } from '@/stores/eventStream';
import { ApiError } from '@/utils/error';
import SecurityView from '@/views/SecurityView.vue';
import { actAs, resetAuthority } from '../helpers/role-authority';

const mockGetOverview = vi.fn();
const mockScanAllContainersApi = vi.fn();
const mockGetContainerSbom = vi.fn();
const mockGetSecurityRuntime = vi.fn();
const mockManageSecurityAsset = vi.fn();
const mockGetAllContainers = vi.fn();
const mockRouterPush = vi.fn().mockResolvedValue(undefined);
const mockIsMobile = ref(false);
const mockWindowNarrow = ref(false);

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mockRouterPush }),
}));

vi.mock('@/services/container', () => ({
  getSecurityVulnerabilityOverview: (...args: unknown[]) => mockGetOverview(...args),
  scanAllContainersApi: (...args: unknown[]) => mockScanAllContainersApi(...args),
  getContainerSbom: (...args: unknown[]) => mockGetContainerSbom(...args),
  getAllContainers: (...args: unknown[]) => mockGetAllContainers(...args),
  scanContainer: vi.fn(),
}));

vi.mock('@/services/server', () => ({
  getSecurityRuntime: (...args: unknown[]) => mockGetSecurityRuntime(...args),
  manageSecurityAsset: (...args: unknown[]) => mockManageSecurityAsset(...args),
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({ isMobile: mockIsMobile, windowNarrow: mockWindowNarrow }),
}));

vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({ updateMode: ref('manual') }),
}));

vi.mock('@/utils/container-mapper', async () => {
  const actual = await vi.importActual<typeof import('@/utils/container-mapper')>(
    '@/utils/container-mapper',
  );
  return { ...actual, mapApiContainers: (containers: unknown[]) => containers };
});

type Row = Record<string, unknown> & { image: string };

/** Rows the stub table renders on top of whatever the composable derives. */
let appendedRows: Row[] = [];

function summaryRow(image: string, overrides: Record<string, unknown> = {}): Row {
  return {
    image,
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
    total: 0,
    fixable: 0,
    ...overrides,
  };
}

const CELLS = ['image', 'critical', 'high', 'medium', 'low', 'fixable', 'total'];

const dataTableStub = defineComponent({
  props: [
    'columns',
    'rows',
    'rowKey',
    'sortKey',
    'sortAsc',
    'selectedKey',
    'hiddenColumnKeys',
    'preferCards',
    'hoistCardSort',
  ],
  emits: ['update:sortKey', 'update:sortAsc', 'row-click', 'update:cardReflowForced'],
  setup() {
    return { appended: () => appendedRows, cells: CELLS };
  },
  template: `
    <div class="dt">
      <button class="dt-sort-key" @click="$emit('update:sortKey', 'high')">key</button>
      <button class="dt-sort-asc" @click="$emit('update:sortAsc', true)">asc</button>
      <button class="dt-reflow" @click="$emit('update:cardReflowForced', true)">reflow</button>
      <div v-for="row in appended()" :key="row.image" class="dt-row" :data-image="row.image">
        <button class="dt-open" @click="$emit('row-click', row)">open</button>
        <div v-for="cell in cells" :key="cell" :class="'cell cell-' + cell">
          <slot :name="'cell-' + cell" :row="row" />
        </div>
        <div class="card"><slot name="card" :row="row" /></div>
      </div>
      <slot name="empty" />
    </div>
  `,
});

const filterBarStub = defineComponent({
  props: ['modelValue', 'showFilters', 'hideViewToggle'],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div class="dfb" :data-mode="modelValue" :data-show="String(showFilters)">
      <button class="dfb-cards" @click="$emit('update:modelValue', 'cards')">cards</button>
      <button class="dfb-filters" @click="$emit('update:showFilters', true)">filters</button>
      <slot name="sort" /><slot name="extra-buttons" /><slot name="filters" />
      <slot name="left" /><slot name="center" />
    </div>
  `,
});

const sortControlStub = defineComponent({
  props: ['columns', 'sortKey', 'sortAsc'],
  template: '<div class="sort-control" />',
});

const columnPickerStub = defineComponent({
  props: ['columns', 'hiddenKeys'],
  emits: ['toggle', 'reset'],
  template: `
    <div class="picker">
      <button class="picker-toggle" @click="$emit('toggle', 'high')">toggle</button>
      <button class="picker-reset" @click="$emit('reset')">reset</button>
    </div>
  `,
});

const detailPanelStub = defineComponent({
  props: [
    'open',
    'isMobile',
    'selectedImage',
    'selectedImageUpdateBlocked',
    'updatesAllowed',
    'selectedImageVulns',
    'selectedImageVulnsWithSafeUrl',
    'sbomState',
    'selectedSbomFormat',
    'selectedVulnExportFormat',
    'showSbomDocument',
  ],
  emits: [
    'update:selectedSbomFormat',
    'update:selectedVulnExportFormat',
    'update:showSbomDocument',
    'download-detail-sbom',
    'download-vuln-report',
    'load-detail-sbom',
    'navigate-to-container-update',
    'open-update',
    'update:open',
  ],
  template: '<div class="detail-stub" />',
});

const chooserStub = defineComponent({
  props: ['choices'],
  emits: ['close', 'open-choice', 'view-all'],
  template: '<div class="chooser-stub" />',
});

const updateDialogStub = defineComponent({
  props: [
    'containerId',
    'containerName',
    'currentTag',
    'newTag',
    'updateKind',
    'updateEligibility',
  ],
  emits: ['update:containerId'],
  template: '<div class="update-dialog-stub" />',
});

const emptyStateStub = defineComponent({
  props: ['scannerMessage', 'scanDisabledReason', 'scannerSetupNeeded', 'scannerReady'],
  emits: ['clear-filters', 'scan-now'],
  template: `
    <div class="empty-stub">
      <button class="empty-clear" @click="$emit('clear-filters')">clear</button>
      <button class="empty-scan" @click="$emit('scan-now')">scan</button>
    </div>
  `,
});

const stubs = {
  DataViewLayout: defineComponent({ template: '<div><slot /><slot name="panel" /></div>' }),
  DataFilterBar: filterBarStub,
  DataSortControl: sortControlStub,
  DataTable: dataTableStub,
  DataTableColumnPicker: columnPickerStub,
  SecurityDetailPanel: detailPanelStub,
  SecurityContainerChooser: chooserStub,
  ContainerUpdateDialog: updateDialogStub,
  SecurityEmptyState: emptyStateStub,
  ScanProgressBanner: true,
  ContainerLinkActions: true,
  AppIcon: true,
};

// Records each v-tooltip value on its element so assertions can read it back.
const tooltipDirective = {
  mounted(el: HTMLElement, binding: { value?: unknown }) {
    el.setAttribute('data-tooltip', String(binding.value ?? ''));
  },
  updated(el: HTMLElement, binding: { value?: unknown }) {
    el.setAttribute('data-tooltip', String(binding.value ?? ''));
  },
};

const mounted: VueWrapper[] = [];

async function mountView(options: { streamOpen?: boolean } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useEventStreamStore().status = options.streamOpen === false ? 'closed' : 'open';
  const wrapper = mount(SecurityView, {
    global: { stubs, directives: { tooltip: tooltipDirective }, plugins: [pinia] },
  });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

function runtime(overrides: Record<string, unknown> = {}) {
  return {
    checkedAt: '2026-12-14T00:00:00.000Z',
    ready: true,
    backend: 'docker',
    availabilityPolicy: 'block',
    gate: { mode: 'on', allowNoWorse: false },
    scanner: {
      enabled: true,
      command: 'trivy',
      commandAvailable: true,
      status: 'ready',
      message: 'Trivy ready',
      scanner: 'trivy',
      server: '',
    },
    signature: {
      enabled: false,
      command: '',
      commandAvailable: null,
      status: 'disabled',
      message: '',
    },
    sbom: { enabled: false, formats: [], generator: 'trivy' },
    providers: [],
    assets: [],
    requirements: [],
    ...overrides,
  };
}

const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

function scanNowButton(wrapper: VueWrapper) {
  return wrapper.findAll('button').find((button) => button.text() === t('securityView.scanNow'));
}

/** The tooltip on the span that wraps the scan button is the reason scanning is off. */
function scanReason(wrapper: VueWrapper): string | null | undefined {
  return scanNowButton(wrapper)?.element.parentElement?.getAttribute('data-tooltip');
}

function blockedEligibility(message?: string) {
  return {
    eligible: false,
    evaluatedAt: '2026-12-14T00:00:00.000Z',
    blockers: [{ reason: 'security-scan-blocked', severity: 'hard', message, actionable: false }],
  };
}

function container(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `name-${id}`,
    server: 'Local',
    currentTag: '1.0.0',
    newTag: '1.1.0',
    updateKind: 'minor',
    ...overrides,
  };
}

describe('SecurityView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    resetPreferences();
    resetAuthority();
    appendedRows = [];
    mockIsMobile.value = false;
    mockWindowNarrow.value = false;
    mockRouterPush.mockResolvedValue(undefined);
    mockGetSecurityRuntime.mockResolvedValue(runtime());
    mockManageSecurityAsset.mockResolvedValue(undefined);
    mockGetAllContainers.mockResolvedValue([]);
    mockGetContainerSbom.mockResolvedValue({});
    mockGetOverview.mockResolvedValue({
      totalContainers: 0,
      scannedContainers: 0,
      latestScannedAt: null,
      images: [],
    });
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      wrapper.unmount();
    }
    resetAuthority();
  });

  describe('runtime tool indicators', () => {
    it('maps tool statuses to tones and shows each tooltip', async () => {
      mockGetSecurityRuntime.mockResolvedValue(
        runtime({
          scanner: {
            ...runtime().scanner,
            status: 'ready',
            server: 'trivy.internal:4954',
          },
          signature: { enabled: true, command: 'cosign', status: 'ready', message: '' },
          sbom: { enabled: true, formats: ['spdx-json', 'cyclonedx-json'], generator: 'syft' },
          providers: [
            { provider: 'trivy', role: 'scanner', status: 'ready', message: '' },
            { provider: 'grype', role: 'scanner', status: 'missing', message: '' },
            { provider: 'syft', role: 'sbom', status: 'disabled', message: '' },
          ],
          assets: [{ provider: 'grype', backend: 'docker', configuredImage: 'g', state: 'ready' }],
        }),
      );
      const wrapper = await mountView();
      const indicators = wrapper.findAllComponents(AppStatusIndicator);

      expect(indicators.map((indicator) => indicator.props('tone'))).toEqual([
        'success',
        'success',
        'info',
        'success',
        'danger',
        'neutral',
      ]);
      const tooltips = indicators.map((indicator) => indicator.attributes('data-tooltip'));
      expect(tooltips[0]).toBe(
        t('securityView.runtimeTools.scannerTooltipServer', {
          message: 'Trivy ready',
          server: 'trivy.internal:4954',
        }),
      );
      expect(tooltips[1]).toBe(
        t('securityView.runtimeTools.cosignTooltip', {
          message: t('securityView.runtimeTools.signatureReady'),
        }),
      );
      expect(tooltips[2]).toBe(
        t('securityView.runtimeTools.sbomEnabled', { formats: 'spdx-json, cyclonedx-json' }),
      );
    });

    it('labels a missing signature tool, a disabled scanner and an empty scanner name', async () => {
      mockGetSecurityRuntime.mockResolvedValue(
        runtime({
          scanner: {
            ...runtime().scanner,
            enabled: false,
            status: 'disabled',
            message: 'ignored',
            scanner: '',
          },
          signature: { enabled: true, command: 'cosign', status: 'missing', message: '' },
        }),
      );
      const wrapper = await mountView();
      const indicators = wrapper.findAllComponents(AppStatusIndicator);

      expect(indicators[0]?.props('label')).toBe(t('securityView.runtimeTools.scanner'));
      expect(indicators[0]?.props('tone')).toBe('neutral');
      expect(indicators[0]?.attributes('data-tooltip')).toBe(
        t('securityView.runtimeTools.scannerTooltip', {
          message: t('securityView.runtimeTools.scannerDisabled'),
        }),
      );
      expect(indicators[1]?.props('tone')).toBe('danger');
      expect(indicators[1]?.attributes('data-tooltip')).toBe(
        t('securityView.runtimeTools.cosignTooltip', {
          message: t('securityView.runtimeTools.signatureMissing', { command: 'cosign' }),
        }),
      );
      expect(indicators[2]?.attributes('data-tooltip')).toBe(
        t('securityView.runtimeTools.sbomDisabled'),
      );
    });

    it('collapses to short indicators with the server and sbom tooltips when compact', async () => {
      mockWindowNarrow.value = true;
      actAs('admin');
      mockGetSecurityRuntime.mockResolvedValue(
        runtime({
          scanner: { ...runtime().scanner, server: 'trivy.internal:4954' },
          sbom: { enabled: true, formats: ['spdx-json'], generator: 'syft' },
          assets: [
            { provider: 'grype', backend: 'docker', configuredImage: 'g', state: 'missing' },
            { provider: 'syft', backend: 'docker', configuredImage: 's', state: 'ready' },
          ],
        }),
      );
      const wrapper = await mountView();
      const indicators = wrapper.findAllComponents(AppStatusIndicator);

      expect(indicators.map((indicator) => indicator.props('label'))).toEqual(['T', 'C', 'S']);
      expect(indicators[0]?.attributes('data-tooltip')).toContain('trivy.internal:4954');
      expect(indicators[2]?.attributes('data-tooltip')).toBe(
        t('securityView.runtimeTools.sbomEnabled', { formats: 'spdx-json' }),
      );

      const assetButtons = wrapper.findAll('button[aria-label]').filter((button) => {
        const label = button.attributes('aria-label');
        return (
          label === t('securityView.runtimeTools.pullAsset', { provider: 'grype' }) ||
          label === t('securityView.runtimeTools.warmAsset', { provider: 'syft' })
        );
      });
      expect(assetButtons).toHaveLength(2);
      await assetButtons[0]?.trigger('click');
      await flushPromises();
      expect(mockManageSecurityAsset).toHaveBeenCalledWith('grype', 'pull');
      await assetButtons[1]?.trigger('click');
      await flushPromises();
      expect(mockManageSecurityAsset).toHaveBeenCalledWith('syft', 'warm');
    });

    it('explains why scanning is off for a broken scanner and for a missing runtime payload', async () => {
      mockGetSecurityRuntime.mockResolvedValue(
        runtime({ scanner: { ...runtime().scanner, status: 'missing', message: 'No trivy' } }),
      );
      const broken = await mountView();
      expect(scanReason(broken)).toBe('No trivy');
      expect(broken.getComponent(emptyStateStub).props('scannerSetupNeeded')).toBe(true);

      mockGetSecurityRuntime.mockResolvedValue(undefined);
      const absent = await mountView();
      expect(scanReason(absent)).toBe(t('securityView.scanAllContainers'));
    });

    it('uses the disabled-scanner label as the scan-off reason', async () => {
      mockGetSecurityRuntime.mockResolvedValue(
        runtime({ scanner: { ...runtime().scanner, status: 'disabled', message: 'x' } }),
      );
      const wrapper = await mountView();
      expect(scanReason(wrapper)).toBe(t('securityView.runtimeTools.scannerDisabled'));
    });
  });

  describe('scan all errors', () => {
    it('shows an API error message and a generic failure for anything else', async () => {
      mockScanAllContainersApi.mockRejectedValueOnce(new ApiError('Scanner is busy', 429));
      const wrapper = await mountView();
      const scanNow = () => scanNowButton(wrapper);
      await scanNow()?.trigger('click');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toContain('Scanner is busy');

      mockScanAllContainersApi.mockRejectedValueOnce(new Error('network down'));
      await scanNow()?.trigger('click');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toContain(t('securityView.scanFailed'));
      expect(wrapper.get('[role="alert"]').text()).not.toContain('network down');
    });

    it('locks scanning when progress is unavailable until a refresh succeeds', async () => {
      const wrapper = await mountView({ streamOpen: false });
      await scanNowButton(wrapper)?.trigger('click');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toContain(
        t('securityView.scanProgressUnavailable'),
      );
      expect(scanNowButton(wrapper)?.attributes('disabled')).toBeDefined();
      expect(scanReason(wrapper)).toBe(t('securityView.scanProgressUnavailable'));

      const refresh = wrapper
        .findAll('[role="alert"] button')
        .find((button) => button.text() === t('containerComponents.fullPageOverview.refresh'));
      await refresh?.trigger('click');
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(scanNowButton(wrapper)?.attributes('disabled')).toBeUndefined();
    });
  });

  describe('table and card rows', () => {
    const deltaRows = () => [
      summaryRow('fixed-one', { delta: { fixed: 1, new: 0 } }),
      summaryRow('fixed-many', { delta: { fixed: 3, new: 0 } }),
      summaryRow('new-one', { delta: { fixed: 0, new: 1 } }),
      summaryRow('new-many', { delta: { fixed: 0, new: 4 } }),
      summaryRow('both', { delta: { fixed: 2, new: 3 } }),
      summaryRow('quiet', { delta: { fixed: 0, new: 0 } }),
      summaryRow('no-delta'),
    ];

    it('renders every delta badge variant with its tooltip in table and card cells', async () => {
      appendedRows = deltaRows();
      const wrapper = await mountView();
      const badgeTooltip = (area: string, image: string) =>
        wrapper
          .get(`[data-image="${image}"] ${area}`)
          .findAll('[data-tooltip]')
          .map((el) => el.attributes('data-tooltip'))
          .filter((text) => text.length > 0);

      expect(badgeTooltip('.cell-image', 'fixed-one')).toContain(
        t('securityView.deltaTooltips.fixedSingle', { count: 1 }),
      );
      expect(badgeTooltip('.cell-image', 'fixed-many')).toContain(
        t('securityView.deltaTooltips.fixedMultiple', { count: 3 }),
      );
      expect(badgeTooltip('.cell-image', 'new-one')).toContain(
        t('securityView.deltaTooltips.newSingle', { count: 1 }),
      );
      expect(badgeTooltip('.cell-image', 'new-many')).toContain(
        t('securityView.deltaTooltips.newMultiple', { count: 4 }),
      );
      expect(badgeTooltip('.cell-image', 'both')).toContain(
        t('securityView.deltaTooltips.both', { fixed: 2, new: 3 }),
      );
      for (const image of ['quiet', 'no-delta']) {
        expect(
          wrapper.get(`[data-image="${image}"] .cell-image`).findAllComponents(AppBadge),
        ).toHaveLength(0);
      }

      expect(badgeTooltip('.card', 'fixed-one')).toContain(
        t('securityView.deltaTooltips.fixedSingle', { count: 1 }),
      );
      expect(badgeTooltip('.card', 'fixed-many')).toContain(
        t('securityView.deltaTooltips.fixedMultiple', { count: 3 }),
      );
      expect(badgeTooltip('.card', 'new-one')).toContain(
        t('securityView.deltaTooltips.newSingle', { count: 1 }),
      );
      expect(badgeTooltip('.card', 'new-many')).toContain(
        t('securityView.deltaTooltips.newMultiple', { count: 4 }),
      );
      expect(badgeTooltip('.card', 'both')).toContain(
        t('securityView.deltaTooltips.both', { fixed: 2, new: 3 }),
      );
      // Only the severity badge: a delta of 0 fixed and 0 new adds nothing.
      expect(wrapper.get('[data-image="quiet"] .card').findAllComponents(AppBadge)).toHaveLength(1);
    });

    it('shows the KEV count in the table cell and the card, and nothing without one', async () => {
      appendedRows = [summaryRow('exploited', { kev: 3, total: 3 }), summaryRow('quiet')];
      const wrapper = await mountView();

      for (const area of ['.cell-image', '.card']) {
        const badge = wrapper.get(`[data-image="exploited"] ${area} [data-test$="kev-count"]`);
        expect(badge.text()).toBe(`3 ${t('securityView.kev.badge')}`);
        expect(badge.attributes('data-tooltip')).toBe(
          t('securityView.kev.countTooltip', { count: 3 }),
        );
        expect(wrapper.find(`[data-image="quiet"] ${area} [data-test$="kev-count"]`).exists()).toBe(
          false,
        );
      }
    });

    it('shows dashes for empty severity cells and counts for populated ones', async () => {
      appendedRows = [
        summaryRow('empty'),
        summaryRow('full', {
          critical: 2,
          high: 3,
          medium: 4,
          low: 5,
          total: 14,
          fixable: 7,
        }),
      ];
      const wrapper = await mountView();

      for (const cell of ['critical', 'high', 'medium', 'low']) {
        expect(wrapper.get(`[data-image="empty"] .cell-${cell}`).text()).toBe('—');
      }
      expect(wrapper.get('[data-image="empty"] .cell-fixable').text()).toBe('0%');
      expect(wrapper.get('[data-image="full"] .cell-critical').text()).toBe('2');
      expect(wrapper.get('[data-image="full"] .cell-high').text()).toBe('3');
      expect(wrapper.get('[data-image="full"] .cell-medium').text()).toBe('4');
      expect(wrapper.get('[data-image="full"] .cell-low').text()).toBe('5');
      expect(wrapper.get('[data-image="full"] .cell-fixable').text()).toBe('50%');
      expect(wrapper.get('[data-image="full"] .cell-total').text()).toBe('14');
    });

    it('wires the table, filter bar and picker events back into view state', async () => {
      appendedRows = [summaryRow('one')];
      const wrapper = await mountView();

      await wrapper.get('.dt-sort-key').trigger('click');
      await wrapper.get('.dt-sort-asc').trigger('click');
      expect(wrapper.getComponent(dataTableStub).props('sortKey')).toBe('high');
      expect(wrapper.getComponent(dataTableStub).props('sortAsc')).toBe(true);

      await wrapper.get('.dt-reflow').trigger('click');
      expect(wrapper.get('.dfb').attributes('data-mode')).toBeDefined();
      expect(wrapper.getComponent(filterBarStub).props('hideViewToggle')).toBe(true);

      await wrapper.get('.dfb-cards').trigger('click');
      expect(wrapper.getComponent(dataTableStub).props('preferCards')).toBe(true);
      await wrapper.get('.dfb-filters').trigger('click');
      expect(wrapper.get('.dfb').attributes('data-show')).toBe('true');

      await wrapper.get('.picker-toggle').trigger('click');
      expect(wrapper.getComponent(dataTableStub).props('hiddenColumnKeys')).toContain('high');
      await wrapper.get('.picker-reset').trigger('click');
      expect(wrapper.getComponent(dataTableStub).props('hiddenColumnKeys')).not.toContain('high');

      const [severitySelect, fixSelect] = wrapper.findAll('select');
      await fixSelect.setValue('yes');
      expect(wrapper.text()).toContain(t('securityView.filters.clearAll'));
      await severitySelect.setValue('CRITICAL');
      await wrapper
        .findAll('button')
        .find((button) => button.text() === t('securityView.filters.clearAll'))
        ?.trigger('click');
      expect((fixSelect.element as HTMLSelectElement).value).toBe('all');
      expect((severitySelect.element as HTMLSelectElement).value).toBe('all');
    });
  });

  describe('update actions', () => {
    beforeEach(() => {
      mockGetAllContainers.mockResolvedValue([
        container('free-1'),
        container('free-2', { name: 'second', newTag: null, server: undefined }),
        container('stuck-msg', { updateEligibility: blockedEligibility('Pinned by policy') }),
        container('stuck-bare', { updateEligibility: blockedEligibility(undefined) }),
      ]);
    });

    it('describes and disables updates that are blocked, and lists several containers', async () => {
      appendedRows = [
        summaryRow('single-msg', { hasUpdate: true, containersWithUpdate: ['stuck-msg'] }),
        summaryRow('single-bare', { hasUpdate: true, containersWithUpdate: ['stuck-bare'] }),
        summaryRow('all-blocked', {
          hasUpdate: true,
          containersWithUpdate: ['stuck-msg', 'stuck-bare'],
        }),
        summaryRow('mixed', { hasUpdate: true, containersWithUpdate: ['free-1', 'stuck-msg'] }),
        summaryRow('one-free', { hasUpdate: true, containersWithUpdate: ['free-1'] }),
        summaryRow('no-ids', { hasUpdate: true }),
      ];
      const wrapper = await mountView();
      const updateButton = (image: string) =>
        wrapper.get(`[data-image="${image}"] .cell-image [data-test="security-update-btn"]`);

      expect(updateButton('single-msg').attributes('data-tooltip')).toBe('Pinned by policy');
      expect(updateButton('single-msg').attributes('disabled')).toBeDefined();
      expect(updateButton('single-bare').attributes('data-tooltip')).toBe(
        t('containerComponents.groupedViews.blockedTooltip'),
      );
      expect(updateButton('all-blocked').attributes('data-tooltip')).toBe(
        t('containerComponents.groupHeader.allBlockedTooltip'),
      );
      expect(updateButton('mixed').attributes('data-tooltip')).toBe(
        t('securityView.updateOneOfButton', { count: 2 }),
      );
      expect(updateButton('mixed').attributes('disabled')).toBeUndefined();
      expect(updateButton('one-free').attributes('data-tooltip')).toBe(
        t('securityView.updateThisContainerButton'),
      );
      expect(updateButton('no-ids').attributes('data-tooltip')).toBe(
        t('securityView.updateThisContainerButton'),
      );
    });

    it('opens the update dialog directly for a single container and for an unknown one', async () => {
      appendedRows = [
        summaryRow('one-free', { hasUpdate: true, containersWithUpdate: ['free-1'] }),
        summaryRow('no-newtag', { hasUpdate: true, containersWithUpdate: ['free-2'] }),
        summaryRow('ghost', { hasUpdate: true, containersWithUpdate: ['not-listed'] }),
      ];
      const wrapper = await mountView();
      const dialog = () => wrapper.getComponent(updateDialogStub);
      const click = (image: string) =>
        wrapper
          .get(`[data-image="${image}"] .cell-image [data-test="security-update-btn"]`)
          .trigger('click');

      await click('one-free');
      expect(dialog().props()).toMatchObject({
        containerId: 'free-1',
        containerName: 'name-free-1',
        currentTag: '1.0.0',
        newTag: '1.1.0',
        updateKind: 'minor',
      });

      await click('no-newtag');
      expect(dialog().props('containerId')).toBe('free-2');
      expect(dialog().props('newTag')).toBeUndefined();

      await click('ghost');
      expect(dialog().props('containerId')).toBe('not-listed');
      expect(dialog().props('containerName')).toBe('not-listed');
      expect(dialog().props('currentTag')).toBeUndefined();

      dialog().vm.$emit('update:containerId', null);
      await flushPromises();
      expect(dialog().props('containerId')).toBeNull();
    });

    it('does nothing for a summary without containers to update', async () => {
      appendedRows = [
        summaryRow('no-ids', { hasUpdate: true }),
        summaryRow('empty-ids', { hasUpdate: true, containersWithUpdate: [] }),
      ];
      const wrapper = await mountView();

      for (const image of ['no-ids', 'empty-ids']) {
        await wrapper
          .get(`[data-image="${image}"] .cell-image [data-test="security-update-btn"]`)
          .trigger('click');
        await wrapper
          .get(`[data-image="${image}"] .cell-image [data-test="security-containers-link"]`)
          .trigger('click');
      }
      expect(wrapper.getComponent(updateDialogStub).props('containerId')).toBeNull();
      expect(wrapper.find('.chooser-stub').exists()).toBe(false);
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it('offers a chooser for several containers and handles its events', async () => {
      appendedRows = [
        summaryRow('mixed', {
          hasUpdate: true,
          containersWithUpdate: ['free-1', 'stuck-msg', 'ghost'],
        }),
      ];
      const wrapper = await mountView();
      const openChooser = () =>
        wrapper
          .get('[data-image="mixed"] .cell-image [data-test="security-update-btn"]')
          .trigger('click');

      await openChooser();
      const choices = wrapper.getComponent(chooserStub).props('choices') as Array<
        Record<string, unknown>
      >;
      expect(choices.map((choice) => [choice.id, choice.name, choice.blocked])).toEqual([
        ['free-1', 'name-free-1', false],
        ['stuck-msg', 'name-stuck-msg', true],
        ['ghost', 'ghost', false],
      ]);
      expect(choices[1]?.blockerMessage).toBe('Pinned by policy');
      expect(choices[2]?.newTag).toBeUndefined();

      wrapper.getComponent(chooserStub).vm.$emit('open-choice', choices[1]);
      await flushPromises();
      expect(wrapper.getComponent(updateDialogStub).props('containerId')).toBeNull();
      expect(wrapper.find('.chooser-stub').exists()).toBe(true);

      wrapper.getComponent(chooserStub).vm.$emit('open-choice', choices[0]);
      await flushPromises();
      expect(wrapper.getComponent(updateDialogStub).props('containerId')).toBe('free-1');
      expect(wrapper.find('.chooser-stub').exists()).toBe(false);

      await openChooser();
      wrapper.getComponent(chooserStub).vm.$emit('view-all');
      await flushPromises();
      expect(mockRouterPush).toHaveBeenCalledWith({
        path: '/containers',
        query: { containerIds: 'free-1,stuck-msg,ghost' },
      });
      expect(wrapper.find('.chooser-stub').exists()).toBe(false);

      await openChooser();
      wrapper.getComponent(chooserStub).vm.$emit('close');
      await flushPromises();
      expect(wrapper.find('.chooser-stub').exists()).toBe(false);
    });

    it('ignores a chooser pick when updates are not permitted', async () => {
      actAs('viewer');
      appendedRows = [
        summaryRow('mixed', { hasUpdate: true, containersWithUpdate: ['free-1', 'free-2'] }),
      ];
      const wrapper = await mountView();
      expect(wrapper.find('[data-test="security-update-btn"]').exists()).toBe(false);
      const vm = wrapper.vm as unknown as {
        openUpdateFromChooser: (choice: Record<string, unknown>) => void;
      };
      vm.openUpdateFromChooser({ id: 'free-1', name: 'n', blocked: false });
      await flushPromises();
      expect(wrapper.getComponent(updateDialogStub).props('containerId')).toBeNull();
    });

    it('guards the chooser helpers when no chooser is open', async () => {
      const wrapper = await mountView();
      // No public control reaches these: the chooser only mounts with a summary set.
      const vm = wrapper.vm as unknown as {
        chooserChoices: unknown[];
        viewAllChooserContainers: () => void;
        resolveContainerChoices: (summary: Row) => unknown[];
      };
      expect(vm.chooserChoices).toEqual([]);
      vm.viewAllChooserContainers();
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(vm.resolveContainerChoices(summaryRow('bare'))).toEqual([]);
    });
  });

  describe('detail panel', () => {
    it('opens a detail for an image without vulnerability data and relays panel events', async () => {
      mockGetAllContainers.mockResolvedValue([container('c-1')]);
      appendedRows = [
        summaryRow('orphan', { hasUpdate: true, containersWithUpdate: ['c-1'] }),
        summaryRow('bare', { hasUpdate: true }),
      ];
      const wrapper = await mountView();
      const panel = () => wrapper.getComponent(detailPanelStub);

      // Nothing selected yet: the relayed events must not act on a missing image.
      panel().vm.$emit('navigate-to-container-update');
      panel().vm.$emit('open-update');
      await flushPromises();
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(wrapper.getComponent(updateDialogStub).props('containerId')).toBeNull();

      await wrapper.get('[data-image="orphan"] .dt-open').trigger('click');
      await flushPromises();
      expect(panel().props('selectedImage')).toMatchObject({ image: 'orphan' });
      expect(panel().props('selectedImageVulns')).toEqual([]);

      panel().vm.$emit('navigate-to-container-update');
      await flushPromises();
      expect(mockRouterPush).toHaveBeenCalledWith({
        path: '/containers',
        query: { containerIds: 'c-1' },
      });
      panel().vm.$emit('open-update');
      await flushPromises();
      expect(wrapper.getComponent(updateDialogStub).props('containerId')).toBe('c-1');

      await wrapper.get('[data-image="bare"] .dt-open').trigger('click');
      await flushPromises();
      mockRouterPush.mockClear();
      panel().vm.$emit('open-update');
      panel().vm.$emit('navigate-to-container-update');
      await flushPromises();
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it('feeds v-model updates from the panel back into its props and closes it', async () => {
      appendedRows = [summaryRow('orphan')];
      const wrapper = await mountView();
      const panel = () => wrapper.getComponent(detailPanelStub);
      await wrapper.get('[data-image="orphan"] .dt-open').trigger('click');
      await flushPromises();
      expect(panel().props('open')).toBe(true);

      panel().vm.$emit('update:selectedSbomFormat', 'cyclonedx-json');
      panel().vm.$emit('update:selectedVulnExportFormat', 'csv');
      panel().vm.$emit('update:showSbomDocument', true);
      await flushPromises();
      expect(panel().props('selectedSbomFormat')).toBe('cyclonedx-json');
      expect(panel().props('selectedVulnExportFormat')).toBe('csv');
      expect(panel().props('showSbomDocument')).toBe(true);

      panel().vm.$emit('load-detail-sbom');
      panel().vm.$emit('download-detail-sbom');
      panel().vm.$emit('download-vuln-report');
      await flushPromises();

      panel().vm.$emit('update:open', false);
      await flushPromises();
      expect(panel().props('open')).toBe(false);
    });
  });

  describe('empty state wiring', () => {
    it('clears filters and rescans from the empty state', async () => {
      mockScanAllContainersApi.mockResolvedValue({ scheduledCount: 0 });
      const wrapper = await mountView();
      await wrapper.get('.empty-clear').trigger('click');
      await wrapper.get('.empty-scan').trigger('click');
      await flushPromises();
      expect(mockScanAllContainersApi).toHaveBeenCalledTimes(1);
    });
  });
});
