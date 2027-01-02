import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import SecurityDetailPanel from '@/views/security/SecurityDetailPanel.vue';
import type { SbomState } from '@/views/security/securityViewTypes';

const detailPanelStub = defineComponent({
  props: ['open', 'isMobile', 'showSizeControls', 'showFullPage'],
  emits: ['update:open'],
  template: `
    <section v-if="open" data-test="security-detail-panel">
      <button type="button" data-test="close-panel" @click="$emit('update:open', false)">x</button>
      <header><slot name="header" /></header>
      <div><slot name="subtitle" /></div>
      <main><slot /></main>
    </section>
  `,
});

const selectedImage = {
  image: 'ghcr.io/acme/web:1.0.0',
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  unknown: 0,
  total: 0,
  fixable: 0,
  hasUpdate: true,
};

const sbomState: SbomState = {
  enabled: true,
  componentCount: 1,
  document: { bomFormat: 'CycloneDX' },
  documentJson: '{}',
  error: null,
  generatedAt: '2026-04-05T06:07:08.000Z',
  loading: false,
  selectedFormat: 'cyclonedx-json',
  showDocument: true,
};

function factory(overrides: Record<string, unknown> = {}) {
  return mount(SecurityDetailPanel, {
    props: {
      open: true,
      isMobile: false,
      selectedImage,
      selectedImageUpdateBlocked: false,
      updatesAllowed: true,
      selectedImageVulns: [],
      selectedImageVulnsWithSafeUrl: [],
      sbomState,
      selectedVulnExportFormat: 'json',
      ...overrides,
    } as never,
    global: {
      stubs: {
        AppIcon: defineComponent({
          props: ['name', 'size'],
          template: '<span class="app-icon-stub" :data-icon="name" />',
        }),
        DetailPanel: detailPanelStub,
        ContainerLinkActions: true,
      },
    },
  });
}

function buttonByText(wrapper: ReturnType<typeof factory>, text: string) {
  const found = wrapper.findAll('button').find((button) => button.text().trim() === text);
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

describe('SecurityDetailPanel coverage', () => {
  it('forwards the panel close request', async () => {
    const wrapper = factory();

    await wrapper.get('[data-test="close-panel"]').trigger('click');

    expect(wrapper.emitted('update:open')).toEqual([[false]]);
  });

  it('emits the update and containers-link actions from the header', async () => {
    const wrapper = factory();

    await wrapper.get('[data-test="security-detail-update-btn"]').trigger('click');
    await wrapper.get('[data-test="security-detail-containers-link"]').trigger('click');

    expect(wrapper.emitted('openUpdate')).toHaveLength(1);
    expect(wrapper.emitted('navigateToContainerUpdate')).toHaveLength(1);
  });

  it('keeps the containers link available when managed updates are disabled', async () => {
    const wrapper = factory({ updatesAllowed: false });
    expect(wrapper.find('[data-test="security-detail-update-btn"]').exists()).toBe(false);
    await wrapper.get('[data-test="security-detail-containers-link"]').trigger('click');
    expect(wrapper.emitted('navigateToContainerUpdate')).toHaveLength(1);
  });

  it('shows the lock icon on a blocked update', () => {
    const wrapper = factory({ selectedImageUpdateBlocked: true });

    expect(
      wrapper
        .get('[data-test="security-detail-update-btn"] .app-icon-stub')
        .attributes('data-icon'),
    ).toBe('lock');
  });

  it('emits the chosen export and SBOM formats from the selects', async () => {
    const wrapper = factory();
    const [exportSelect, sbomSelect] = wrapper.findAll('select');

    await exportSelect.setValue('csv');
    await sbomSelect.setValue('spdx-json');

    expect(wrapper.emitted('update:selectedVulnExportFormat')).toEqual([['csv']]);
    expect(wrapper.emitted('update:selectedSbomFormat')).toEqual([['spdx-json']]);
    expect(wrapper.emitted('loadDetailSbom')).toHaveLength(1);
  });

  it('refreshes the SBOM and toggles the document view', async () => {
    const wrapper = factory();

    await buttonByText(wrapper, 'Refresh').trigger('click');
    await buttonByText(wrapper, 'Hide').trigger('click');

    expect(wrapper.emitted('loadDetailSbom')).toHaveLength(1);
    expect(wrapper.emitted('update:showSbomDocument')).toEqual([[false]]);
    await wrapper.setProps({ sbomState: { ...sbomState, showDocument: false } });
    await buttonByText(wrapper, 'View').trigger('click');
    expect(wrapper.emitted('update:showSbomDocument')).toEqual([[false], [true]]);
  });

  it('shows the SBOM error message', () => {
    const wrapper = factory({ sbomState: { ...sbomState, error: 'SBOM unavailable' } });

    expect(wrapper.text()).toContain('SBOM unavailable');
  });

  it('shows the loading label on the refresh button while the SBOM loads', () => {
    const wrapper = factory({ sbomState: { ...sbomState, loading: true } });

    expect(buttonByText(wrapper, 'Loading...').attributes('disabled')).toBeDefined();
  });
});
