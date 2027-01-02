import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import ContainerFullPageOverviewTab from '@/components/containers/ContainerFullPageOverviewTab.vue';

function makeContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-1',
    name: 'nginx',
    image: 'nginx',
    currentTag: '1.0',
    status: 'running',
    registry: 'hub',
    registryUrl: '',
    registryName: '',
    registryError: '',
    newTag: undefined as string | undefined,
    updateKind: null as string | null,
    noUpdateReason: '',
    suggestedTag: undefined as string | undefined,
    sourceRepo: '',
    releaseLink: '',
    includeTags: '',
    excludeTags: '',
    transformTags: '',
    triggerInclude: '',
    triggerExclude: '',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

const selectedContainer = ref(makeContainer());
const selectedComposePaths = ref<string[]>([]);
const selectedRuntimeDriftWarnings = ref<string[]>([]);
const selectedLifecycleHooks = ref({
  preUpdate: '',
  postUpdate: '',
  timeoutLabel: '60000ms',
  preAbortBehavior: '',
});
const detailVulnerabilityLoading = ref(false);
const detailSbomLoading = ref(false);
const detailVulnerabilityError = ref<string | null>(null);
const vulnerabilityPreview = ref<{ id: string; severity: string }[]>([]);
const detailSbomError = ref<string | null>(null);
const sbomDocument = ref<Record<string, unknown> | null>(null);
const sbomComponentCount = ref<number | null>(null);
const sbomGeneratedAt = ref<string | null>(null);
const lifecycleHookTemplateVariables = ref<{ name: string; description: string }[]>([]);
const selectedSbomFormat = ref('spdx-json');
const mockLoadDetailSecurityData = vi.fn();
const mockLoadDetailSbom = vi.fn();

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => ({
    selectedContainer,
    selectedRuntimeOrigins: ref({ entrypoint: 'unknown', cmd: 'unknown' }),
    runtimeOriginStyle: () => ({}),
    runtimeOriginLabel: () => 'unknown',
    selectedRuntimeDriftWarnings,
    selectedComposePaths,
    selectedLifecycleHooks,
    lifecycleHookTemplateVariables,
    selectedAutoRollbackConfig: ref({
      enabledLabel: 'Disabled',
      windowLabel: '300000ms',
      intervalLabel: '10000ms',
    }),
    formatTimestamp: (value: string) => value,
    detailVulnerabilityLoading,
    detailSbomLoading,
    loadDetailSecurityData: mockLoadDetailSecurityData,
    detailVulnerabilityError,
    vulnerabilitySummary: ref({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }),
    vulnerabilityTotal: ref(0),
    vulnerabilityPreview,
    severityStyle: () => ({ bg: 'var(--dd-bg-inset)', text: 'var(--dd-text)' }),
    normalizeSeverity: (severity: string) => severity,
    getVulnerabilityPackage: () => 'pkg',
    sbomEnabled: ref(true),
    selectedSbomFormat,
    loadDetailSbom: mockLoadDetailSbom,
    detailSbomError,
    sbomDocument,
    sbomComponentCount,
    sbomGeneratedAt,
    registryColorBg: () => 'var(--dd-bg-inset)',
    registryColorText: () => 'var(--dd-text)',
    registryLabel: () => 'Docker Hub',
    updateKindColor: () => ({ bg: 'var(--dd-bg-inset)', text: 'var(--dd-text)' }),
  }),
}));

function mountComponent() {
  return mount(ContainerFullPageOverviewTab, {
    global: {
      stubs: { AppIcon: { template: '<span />', props: ['name', 'size'] } },
    },
  });
}

describe('ContainerFullPageOverviewTab coverage', () => {
  afterEach(() => {
    lifecycleHookTemplateVariables.value = [];
    selectedSbomFormat.value = 'spdx-json';
    mockLoadDetailSecurityData.mockReset();
    mockLoadDetailSbom.mockReset();
    selectedContainer.value = makeContainer();
    selectedComposePaths.value = [];
    selectedRuntimeDriftWarnings.value = [];
    selectedLifecycleHooks.value = {
      preUpdate: '',
      postUpdate: '',
      timeoutLabel: '60000ms',
      preAbortBehavior: '',
    };
    detailVulnerabilityLoading.value = false;
    detailSbomLoading.value = false;
    detailVulnerabilityError.value = null;
    vulnerabilityPreview.value = [];
    detailSbomError.value = null;
    sbomDocument.value = null;
    sbomComponentCount.value = null;
    sbomGeneratedAt.value = null;
  });

  it('lists mounted volumes', () => {
    selectedContainer.value = makeContainer({
      details: { ports: [], volumes: ['/host:/data'], env: [], labels: [] },
    });

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('/host:/data');
    expect(wrapper.text()).not.toContain('No volumes mounted');
  });

  it('renders a single compose path without an index and several with indexes', async () => {
    selectedComposePaths.value = ['/stack/compose.yml'];
    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('/stack/compose.yml');
    expect(wrapper.text()).not.toContain('#1');

    selectedComposePaths.value = ['/stack/compose.yml', '/stack/override.yml'];
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain('#1');
    expect(wrapper.text()).toContain('#2');
  });

  it('shows the no-update reason only when there is no new tag', async () => {
    selectedContainer.value = makeContainer({ noUpdateReason: 'No compatible tags found' });
    const wrapper = mountComponent();
    expect(wrapper.text()).toContain('No compatible');

    selectedContainer.value = makeContainer({
      newTag: '2.0',
      updateKind: 'major',
      noUpdateReason: 'No compatible tags found',
    });
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).not.toContain('No compatible');
  });

  it('renders the registry error banner', () => {
    selectedContainer.value = makeContainer({ registryError: 'Registry unreachable' });

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Registry unreachable');
  });

  it('renders runtime drift warnings', () => {
    selectedRuntimeDriftWarnings.value = ['Entrypoint differs from desired config'];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Entrypoint differs from desired config');
  });

  it('lists lifecycle hook template variables', () => {
    lifecycleHookTemplateVariables.value = [{ name: '{{name}}', description: 'Container name' }];

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('{{name}}');
    expect(wrapper.text()).toContain('Container name');
  });

  it('updates the selected SBOM format from the select', async () => {
    const wrapper = mountComponent();

    await wrapper.get('select').setValue('cyclonedx-json');

    expect(selectedSbomFormat.value).toBe('cyclonedx-json');
  });

  it('renders the pre-update abort behavior note', () => {
    selectedLifecycleHooks.value = {
      preUpdate: 'echo pre',
      postUpdate: 'echo post',
      timeoutLabel: '1000ms',
      preAbortBehavior: 'Abort on pre-update failure',
    };

    const wrapper = mountComponent();

    expect(wrapper.text()).toContain('Abort on pre-update failure');
    expect(wrapper.text()).toContain('echo pre');
    expect(wrapper.text()).toContain('echo post');
  });

  describe('security card', () => {
    it('wires the refresh and refresh-SBOM buttons', async () => {
      const wrapper = mountComponent();
      const buttons = wrapper.findAll('button');

      await buttons.find((button) => button.text().trim() === 'Refresh')?.trigger('click');
      await buttons.find((button) => button.text().trim() === 'Refresh SBOM')?.trigger('click');

      expect(mockLoadDetailSecurityData).toHaveBeenCalledTimes(1);
      expect(mockLoadDetailSbom).toHaveBeenCalledTimes(1);
    });

    it('shows the vulnerability loading state and the refreshing label', () => {
      detailVulnerabilityLoading.value = true;

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('Loading vulnerability data');
      expect(wrapper.text()).toContain('Refreshing');
    });

    it('shows the refreshing label while only the SBOM is loading', () => {
      detailSbomLoading.value = true;

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('Refreshing');
      expect(wrapper.text()).toContain('Loading SBOM');
    });

    it('shows the vulnerability error', () => {
      detailVulnerabilityError.value = 'Scan failed';

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('Scan failed');
    });

    it('lists the vulnerability preview rows', () => {
      vulnerabilityPreview.value = [{ id: 'CVE-2026-0001', severity: 'high' }];

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('CVE-2026-0001');
      expect(wrapper.text()).toContain('pkg');
    });

    it('shows the SBOM error ahead of the loading state', () => {
      detailSbomError.value = 'SBOM failed';
      detailSbomLoading.value = true;

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('SBOM failed');
      expect(wrapper.text()).not.toContain('Loading SBOM document');
    });

    it('shows the SBOM loading document state', () => {
      detailSbomLoading.value = true;

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('Loading SBOM document');
    });

    it('renders SBOM details with component count and generated timestamp', () => {
      sbomDocument.value = { bomFormat: 'spdx' };
      sbomComponentCount.value = 42;
      sbomGeneratedAt.value = '2026-03-13T00:00:00Z';

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('42');
      expect(wrapper.text()).toContain('2026-03-13T00:00:00Z');
    });

    it('omits the component count and timestamp when the SBOM lacks them', () => {
      sbomDocument.value = { bomFormat: 'spdx' };
      sbomComponentCount.value = null;
      sbomGeneratedAt.value = null;

      const wrapper = mountComponent();

      expect(wrapper.text()).toContain('spdx-json');
      expect(wrapper.text()).not.toContain('2026-03-13');
    });
  });
});
